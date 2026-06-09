export function mapModel(model, browserService) {
  const localModelId = browserService.localModelId;
  if (!model || model === localModelId) return localModelId;
  return model;
}

export function buildModelList(browserService) {
  const created = Math.floor(Date.now() / 1000);
  return {
    object: 'list',
    data: [
      {
        id: browserService.localModelId,
        object: 'model',
        created,
        owned_by: browserService.ownedBy
      }
    ]
  };
}

export function buildOllamaTags(browserService) {
  return {
    models: [
      {
        name: browserService.localModelId,
        model: browserService.localModelId,
        modified_at: new Date().toISOString(),
        size: 0,
        digest: browserService.backend,
        details: {
          format: 'openai-compatible-proxy',
          family: browserService.family,
          parameter_size: 'remote-web-session',
          quantization_level: 'none'
        }
      }
    ]
  };
}
