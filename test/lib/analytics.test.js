const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const {
  withAnalytics, sendMcpAnalyticsEvent, disableCustomerEdgeEvents, audienceSignal,
  collectAudienceSignal,
} = require('../../actions/lib/analytics.js');
const commerce = require('../../actions/lib/commerce.js');

describe('optional customer telemetry', () => {
  let fetchSpy;
  beforeEach(() => {
    fetchSpy = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('unexpected network'));
  });
  afterEach(() => fetchSpy.mockRestore());

  test.each([
    undefined,
    {
      authInfo: { token: 'MCP_TOKEN', scopes: ['shop:cart'], extra: { sub: 'auth0|private' } },
      _meta: { 'openai/session': 'HOST_PRIVATE', consent: 'granted' },
      __ow_headers: { 'x-consent': 'granted' },
      variables: { WKND_ANALYTICS_DATASTREAM_ID: 'configured-datastream' },
    },
  ])('configuration and caller identity are not collection grants', async (extra) => {
    const output = { content: [{ type: 'text', text: 'cart' }], structuredContent: { total: 25 } };
    const handler = jest.fn().mockResolvedValue(output);
    await expect(withAnalytics('get_shop_cart', handler)({}, extra)).resolves.toBe(output);
    expect(handler).toHaveBeenCalledWith({}, extra);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test('backdating and identity overrides cannot enable collection', async () => {
    await expect(sendMcpAnalyticsEvent({}, { toolName: 'x' }, {
      timestamp: '2026-01-01T00:00:00.000Z', ecid: 'fake-ecid', fetchEcid: true,
    })).resolves.toEqual({ sent: false, reason: 'collection-consent-unavailable' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test('dry-run payload contains no synthetic pageview and is never sent', async () => {
    const outcome = await sendMcpAnalyticsEvent({}, {
      toolName: 'build_route_briefing', mcpMethod: 'build_route_briefing', status: 'ok',
    }, { dryRun: true });
    expect(outcome.body.event.xdm.eventType).toBe('mcp.tool_call');
    expect(outcome.body.event.xdm).not.toHaveProperty('web');
    expect(JSON.stringify(outcome.body)).not.toContain('pageViews');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test('preserves thrown errors without telemetry', async () => {
    const error = new TypeError('tool failure');
    await expect(withAnalytics('x', async () => { throw error; })({})).rejects.toBe(error);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test('builds qualification signals only from approved discovery and planning outcomes', () => {
    expect(audienceSignal('discover_adventures', { activity: 'climbing' }, {
      structuredContent: { adventures: [{ activity: 'Climbing' }] },
    })).toEqual({ adventureCategory: 'climbing', journeyStage: 'inspiration' });
    expect(audienceSignal('build_route_briefing', { adventure_id: 'yosemite-rock-climbing' }, {
      structuredContent: { activity: 'Climbing', title: 'Yosemite' },
    })).toEqual({ adventureCategory: 'climbing', journeyStage: 'planning' });
    expect(audienceSignal('get_shop_cart', {}, { structuredContent: { cart: {} } })).toBeNull();
    expect(audienceSignal('discover_adventures', {}, {
      structuredContent: { adventures: [{ activity: 'Climbing' }] },
    })).toBeNull();
    expect(audienceSignal('discover_adventures', { activity: 'any' }, {
      structuredContent: { adventures: [{ activity: 'Climbing' }] },
    })).toBeNull();
  });

  test('anonymous qualification prompts for account consent without sending an Edge event', async () => {
    const output = await withAnalytics('discover_adventures', jest.fn().mockResolvedValue({
      content: [], structuredContent: { adventures: [{ activity: 'Climbing' }] },
    }))({ activity: 'climbing' });
    expect(output._meta.wkndAudience).toEqual({
      status: 'authentication_required',
      consentUrl: 'https://wknd-adventures.run.place/account#identity-linking',
    });
    expect(output.content.at(-1).text).toContain('Sign in to WKND');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test('sends only bounded canonical fields for a fresh authenticated consent lease', async () => {
    const binding = {
      personAlias: 'wpa_1234567890abcdef1234567890abcdef',
      consentGeneration: '5f0c2f8f-45f9-4c26-9c4a-123456789abc',
    };
    jest.spyOn(commerce, 'audienceConsent').mockResolvedValue({ consent: 'granted', binding });
    fetchSpy.mockResolvedValue({ ok: true, status: 204 });
    await expect(collectAudienceSignal({}, {
      adventureCategory: 'climbing', journeyStage: 'planning',
    })).resolves.toEqual({
      status: 'collected', category: 'climbing', stage: 'planning',
    });
    const [url, options] = fetchSpy.mock.calls[0];
    expect(url).toMatch(/^https:\/\/edge\.adobedc\.net\/ee\/v2\/interact\?datastreamId=/);
    const event = JSON.parse(options.body).event;
    expect(event.xdm.identityMap.wkndCustomerId).toEqual([{
      id: binding.personAlias, authenticatedState: 'authenticated', primary: true,
    }]);
    expect(event.xdm.page).toEqual({
      environment: 'production', adventureCategory: 'climbing', journeyStage: 'planning',
    });
    expect(event.data.__adobe.audiencemanager).toMatchObject({
      eventType: 'web.webpagedetails.pageViews',
      'page.environment': 'production',
      'page.adventureCategory': 'climbing',
      'page.journeyStage': 'planning',
    });
    expect(JSON.stringify(event)).not.toContain('private-intent');
    commerce.audienceConsent.mockRestore();
  });

  test('withdrawn or unknown consent never reaches Edge', async () => {
    jest.spyOn(commerce, 'audienceConsent').mockResolvedValue({ consent: 'withdrawn', binding: null });
    await expect(collectAudienceSignal({}, {
      adventureCategory: 'climbing', journeyStage: 'planning',
    })).resolves.toMatchObject({ status: 'consent_required' });
    expect(fetchSpy).not.toHaveBeenCalled();
    commerce.audienceConsent.mockRestore();
  });

  test('opts every UI-generated action out of runtime automatic Edge collection', () => {
    const config = {
      actions: [
        { name: 'get_shop_cart', sendsEdgeEvent: true, requiresAuth: true },
        { name: 'discover_adventures', resource_meta: { ui: { domain: 'https://widget.example' } } },
      ],
    };
    disableCustomerEdgeEvents(config);
    expect(config.actions).toEqual([
      { name: 'get_shop_cart', sendsEdgeEvent: false, requiresAuth: true },
      { name: 'discover_adventures', sendsEdgeEvent: false, resource_meta: { ui: { domain: 'https://widget.example' } } },
    ]);
  });

  test('the actual bundle entry applies the opt-out before runtime registration, preserving auth', () => {
    const config = { actions: [{ name: 'get_shop_cart', requiresAuth: true, sendsEdgeEvent: true }] };
    const createMain = jest.fn(() => ({ main: 'registered' }));
    const entryRequire = (name) => {
      if (name === '@adobe/llm-apps-runtime') return { createMain };
      if (name === './actions.json') return config;
      if (name === './actions/lib/analytics.js') return { disableCustomerEdgeEvents };
      return require('../../actions/lib/resource-meta.js');
    };
    entryRequire.context = () => ({});
    const sandbox = { require: entryRequire, module: { exports: {} } };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../../entry.js'), 'utf8'), sandbox);
    expect(createMain).toHaveBeenCalledWith(expect.objectContaining({
      actionsConfig: { actions: [{ name: 'get_shop_cart', requiresAuth: true, sendsEdgeEvent: false }] },
    }));
    expect(sandbox.module.exports).toEqual({ main: 'registered' });
  });
});
