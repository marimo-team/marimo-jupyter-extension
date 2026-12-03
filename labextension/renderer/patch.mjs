const scopeImport =
  'import { outputScope } from "@jupyter-marimo/renderer-scope";\n';

// Transform only the imports from the pinned renderer build. Missing anchors
// indicate an incompatible upstream revision and should fail the build.
const changes = {
  'core/dom/uiregistry.ts': [
    [
      'private constructor() {',
      'public constructor(private readonly sendValue?: (id: UIElementId, value: ValueType) => void) {',
    ],
    [
      '      document.dispatchEvent(',
      '      if (this.sendValue) {\n        this.sendValue(objectId, value);\n        return;\n      }\n      document.dispatchEvent(',
    ],
  ],
  'core/dom/ui-element.ts': [
    [
      'import { UI_ELEMENT_REGISTRY } from "./uiregistry";',
      `${scopeImport}import type { UIElementRegistry } from "./uiregistry";`,
    ],
    [
      '    private initialized = false;',
      '    private initialized = false;\n    private registry?: UIElementRegistry;',
    ],
    [
      '      const objectId = UIElementId.parseOrThrow(this);\n      this.inputListener',
      '      const registry = this.registry;\n      if (!registry) return;\n      const objectId = UIElementId.parseOrThrow(this);\n      this.inputListener',
    ],
    [
      '    public connectedCallback() {\n      this.init();',
      '    public connectedCallback() {\n      this.registry = outputScope(this)?.elements;\n      if (!this.registry) return;\n      this.initialized = false;\n      this.init();',
    ],
    ['UI_ELEMENT_REGISTRY.has', 'registry.has'],
    [
      'UI_ELEMENT_REGISTRY.registerInstance(\n',
      'registry.registerInstance(\n',
    ],
    [
      'UI_ELEMENT_REGISTRY.broadcastValueUpdate',
      'registry.broadcastValueUpdate',
    ],
    [
      'UI_ELEMENT_REGISTRY.registerInstance(objectId, child)',
      'this.registry.registerInstance(objectId, child)',
    ],
    ['UI_ELEMENT_REGISTRY.removeInstance', 'this.registry?.removeInstance'],
  ],
  'plugins/plugins.ts': [
    [
      'import { initializeSidebarElement } from "./core/sidebar-element";\n',
      '',
    ],
    ['  initializeSidebarElement();\n', ''],
  ],
  'plugins/core/registerReactComponent.tsx': [
    [
      'import { FUNCTIONS_REGISTRY } from "@/core/functions/FunctionRegistry";',
      scopeImport,
    ],
    [
      '          const response = await FUNCTIONS_REGISTRY.request({',
      '          const scope = outputScope(hostElement);\n          invariant(scope, "Output session is unavailable");\n          const response = await scope.functions.request({',
    ],
    [
      '    public connectedCallback() {',
      '    public connectedCallback() {\n      if (!outputScope(this)) return;',
    ],
    [
      '      this.mounted = true;\n\n      invariant(this.root,',
      '      const scope = outputScope(this);\n      if (!scope) return;\n      this.mounted = true;\n\n      invariant(this.root,',
    ],
    ['<Provider store={store}>', '<Provider store={scope.store}>'],
    [
      'parseInitialValue(this, UIElementRegistry.INSTANCE)',
      'parseInitialValue(this, scope.elements)',
    ],
    ['import { UIElementRegistry } from "@/core/dom/uiregistry";\n', ''],
    [
      '  return sheet.href.startsWith(window.location.origin);',
      '  return new URL(sheet.href).pathname.includes("/marimo-renderer/");',
    ],
  ],
  'plugins/impl/anywidget/AnyWidgetPlugin.tsx': [
    ['import { WIDGET_REGISTRY } from "./registry";', scopeImport],
    [
      '    WIDGET_REGISTRY.createView({',
      '    const scope = outputScope(props.host);\n    if (!scope) return;\n    scope.widgets.createView({',
    ],
    [
      '  }, [canCreateView, modelId]);',
      '  }, [canCreateView, modelId, props.host]);',
    ],
  ],
  'plugins/impl/anywidget/registry.ts': [
    [
      '  notification: NotificationMessageData<"model-lifecycle">,',
      '  notification: NotificationMessageData<"model-lifecycle">,\n  sendModelValue?: (request: ModelRequest) => Promise<unknown>,',
    ],
    [
      'await getRequestClient().sendModelValue(request);',
      'await (sendModelValue ?? getRequestClient().sendModelValue)(request);',
    ],
    [
      'new Model(stateWithBuffers, comm, signal)',
      'new Model(stateWithBuffers, comm, signal, registry)',
    ],
  ],
  'plugins/impl/anywidget/model.ts': [
    [
      'public constructor(data: T, comm: MarimoComm<T>, signal?: AbortSignal) {',
      'public constructor(data: T, comm: MarimoComm<T>, signal?: AbortSignal, private readonly resolver = Model._modelManager) {',
    ],
    [
      'const model = await Model._modelManager.getModel(model_id);',
      'const model = await this.resolver.getModel(model_id);',
    ],
  ],
  'plugins/impl/FormPlugin.tsx': [
    [
      'import { UI_ELEMENT_REGISTRY } from "@/core/dom/uiregistry";',
      scopeImport,
    ],
    [
      'interface FormProps extends Data, Functions {',
      'interface FormProps extends Data, Functions {\n  hostElement: HTMLElement;',
    ],
    [
      'const Form = ({\n  elementId,',
      'const Form = ({\n  hostElement,\n  elementId,',
    ],
    [
      '}: FormProps) => {\n',
      '}: FormProps) => {\n  const scope = outputScope(hostElement);\n',
    ],
    ['UI_ELEMENT_REGISTRY.lookupValue', 'scope?.elements.lookupValue', 3],
    [
      'if (objectId === elementId) {',
      'if (scope && objectId === elementId && outputScope(target) === scope) {',
    ],
    [
      '<Form {...data} {...rest} {...functions} />',
      '<Form {...data} {...rest} {...functions} hostElement={rest.host} />',
    ],
  ],
  'plugins/impl/mpl-interactive/MplInteractivePlugin.tsx': [
    [
      'import { WIDGET_REGISTRY } from "@/plugins/impl/anywidget/registry";',
      scopeImport,
    ],
    [
      'model = await WIDGET_REGISTRY.getModel(id);',
      'const scope = outputScope(props.host);\n      if (!scope) return;\n      model = await scope.widgets.getModel(id);',
    ],
  ],
};

export function scopeRenderer(frontend) {
  const source = `${frontend.replaceAll('\\', '/')}/src/`;
  return {
    name: 'jupyter-marimo-renderer-scope',
    enforce: 'pre',
    transform(code, id) {
      const path = id.replaceAll('\\', '/');
      if (!path.startsWith(source)) {
        return;
      }
      const patches = changes[path.slice(source.length)];
      if (!patches) {
        return;
      }
      for (const [anchor, replacement, count = 1] of patches) {
        const found = code.split(anchor).length - 1;
        if (found !== count) {
          throw new Error(
            `Expected ${count} occurrence(s) of ${anchor} in ${id}, found ${found}`,
          );
        }
        code = code.replaceAll(anchor, replacement);
      }
      return code;
    },
  };
}
