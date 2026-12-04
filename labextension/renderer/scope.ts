import type { UIElementRegistry } from '@/core/dom/uiregistry';
import type { FUNCTIONS_REGISTRY } from '@/core/functions/FunctionRegistry';
import type { JotaiStore } from '@/core/state/jotai';
import type { WidgetRegistry } from '@/plugins/impl/anywidget/registry';

export interface RendererScope {
  readonly elements: UIElementRegistry;
  readonly functions: typeof FUNCTIONS_REGISTRY;
  readonly widgets: WidgetRegistry;
  readonly store: JotaiStore;
}

const scopes = new WeakMap<Element, RendererScope>();

export function registerOutput(
  node: Element,
  scope: RendererScope,
): () => void {
  scopes.set(node, scope);
  return () => scopes.delete(node);
}

export function outputScope(node: Node): RendererScope | undefined {
  let parent: Node | null = node;
  while (parent) {
    if (parent instanceof Element) {
      const scope = scopes.get(parent);
      if (scope) {
        return scope;
      }
    }
    parent = parent instanceof ShadowRoot ? parent.host : parent.parentNode;
  }
  return undefined;
}
