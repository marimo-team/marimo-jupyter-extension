// Entry bundled against the exact marimo revision declared in build.mjs.
import { createStore, Provider } from 'jotai';
import type { ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import { OutputRenderer } from '@/components/editor/Output';
import { TooltipProvider } from '@/components/ui/tooltip';
import type { UIElementId } from '@/core/cells/ids';
import { userConfigAtom } from '@/core/config/config';
import { UIElementRegistry } from '@/core/dom/uiregistry';
import type { ValueType } from '@/core/dom/events';
import type { NotificationMessageData } from '@/core/kernel/messages';
import { initialModeAtom } from '@/core/mode';
import { DeferredRequestRegistry } from '@/core/network/DeferredRequestRegistry';
import { requestClientAtom } from '@/core/network/requests';
import type {
  EditRequests,
  InvokeFunctionRequest,
  RunRequests,
} from '@/core/network/types';
import { store } from '@/core/state/jotai';
import {
  handleWidgetMessage,
  WidgetRegistry,
} from '@/plugins/impl/anywidget/registry';
import type { WidgetModelId } from '@/plugins/impl/anywidget/types';
import { initializePlugins } from '@/plugins/plugins';
import { safeExtractSetUIElementMessageBuffers } from '@/utils/json/base64';
import { registerOutput } from './scope';
import '@/css/index.css';

type Notification = Readonly<{ op: string; [key: string]: unknown }>;

interface Output {
  readonly mimetype: string;
  readonly data: string;
}

interface Connection {
  request(path: string, body: unknown): Promise<unknown>;
  assetUrl(path: string): string;
  error(error: unknown): void;
}

type FunctionResult = NotificationMessageData<'function-call-result'>;

initializePlugins();
store.set(initialModeAtom, 'edit');
const applyTheme = () => {
  const theme =
    document.body.dataset.jpThemeLight === 'false' ? 'dark' : 'light';
  store.set(userConfigAtom, (config) => ({
    ...config,
    display: { ...config.display, theme },
  }));
};
applyTheme();
new MutationObserver(applyTheme).observe(document.body, {
  attributes: true,
  attributeFilter: ['data-jp-theme-light'],
});

export function createRendererSession(connection: Connection) {
  const sessionStore = createStore();
  sessionStore.set(initialModeAtom, 'edit');
  const modelIds = new Set<WidgetModelId>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const mounts = new Set<() => void>();
  const widgets = new WidgetRegistry(undefined, () => true);
  const elements = new UIElementRegistry((id, value) => {
    void connection
      .request('/api/kernel/set_ui_element_value', {
        objectIds: [id],
        values: [value],
      })
      .catch(connection.error);
  });
  const sendModelValue = (request: unknown) =>
    connection.request('/api/kernel/set_model_value', request);
  const functions = new DeferredRequestRegistry<
    Omit<InvokeFunctionRequest, 'functionCallId'>,
    FunctionResult
  >('function-call-result', async (id, request) => {
    timers.set(
      id,
      setTimeout(() => {
        timers.delete(id);
        functions.reject(
          id,
          new Error('marimo did not respond to the widget'),
        );
      }, 30_000),
    );
    try {
      await connection.request('/api/kernel/function_call', {
        ...request,
        functionCallId: id,
      });
    } catch (error) {
      clearTimeout(timers.get(id));
      timers.delete(id);
      throw error;
    }
  });
  sessionStore.set(requestClientAtom, {
    sendModelValue,
    sendComponentValues: (request) =>
      connection.request('/api/kernel/set_ui_element_value', request),
    sendFunctionRequest: (request) =>
      connection.request('/api/kernel/function_call', request),
  } as EditRequests & RunRequests);
  const scope = { elements, widgets, functions, store: sessionStore };

  const assetUrls = (data: string) =>
    data.replace(/\.\/@file\/[^"'<>\s\\]+/g, (path) =>
      connection.assetUrl(path),
    );

  function updateValue(id: UIElementId, value: ValueType) {
    if (!elements.has(id)) {
      elements.set(id, value);
    }
    elements.broadcastMessage(
      id,
      { type: 'marimo-ui-value-update', value },
      [],
    );
  }

  let disposed = false;
  return {
    mount(node: HTMLElement, output: Output) {
      if (disposed) {
        return () => undefined;
      }
      const unregister = registerOutput(node, scope);
      const root = createRoot(node);
      const data = assetUrls(output.data);
      root.render(
        <Provider store={sessionStore}>
          <TooltipProvider>
            <div className="marimo" data-jupyter-marimo-output="">
              <OutputRenderer
                message={{
                  channel: 'output',
                  mimetype: output.mimetype as ComponentProps<
                    typeof OutputRenderer
                  >['message']['mimetype'],
                  data,
                }}
                renderFallback={() => <pre>{data}</pre>}
              />
            </div>
          </TooltipProvider>
        </Provider>,
      );
      const unmount = () => {
        if (!mounts.delete(unmount)) {
          return;
        }
        root.unmount();
        unregister();
      };
      mounts.add(unmount);
      return unmount;
    },
    async notify(notification: Notification) {
      if (disposed) {
        return;
      }
      switch (notification.op) {
        case 'kernel-ready': {
          const ready =
            notification as unknown as NotificationMessageData<'kernel-ready'>;
          for (const [id, value] of Object.entries(ready.ui_values ?? {})) {
            updateValue(id as UIElementId, value);
          }
          break;
        }
        case 'send-ui-element-message': {
          const update =
            notification as unknown as NotificationMessageData<'send-ui-element-message'>;
          if (!update.ui_element) {
            break;
          }
          const message = update.message as {
            type?: string;
            value?: ValueType;
          };
          if (message?.type === 'marimo-ui-value-update') {
            updateValue(update.ui_element, message.value);
          } else {
            elements.broadcastMessage(
              update.ui_element,
              update.message,
              safeExtractSetUIElementMessageBuffers(update),
            );
          }
          break;
        }
        case 'remove-ui-elements': {
          const removed =
            notification as unknown as NotificationMessageData<'remove-ui-elements'>;
          elements.removeElementsByCell(removed.cell_id);
          break;
        }
        case 'model-lifecycle': {
          const model =
            notification as unknown as NotificationMessageData<'model-lifecycle'>;
          const spec =
            'esm_spec' in model.message ? model.message.esm_spec : undefined;
          if (model.message.method === 'close') {
            modelIds.delete(model.model_id);
          } else {
            modelIds.add(model.model_id);
          }
          await handleWidgetMessage(
            widgets,
            spec?.url.startsWith('./@file/')
              ? {
                  ...model,
                  message: {
                    ...model.message,
                    esm_spec: { ...spec, url: connection.assetUrl(spec.url) },
                  },
                }
              : model,
            sendModelValue,
          );
          break;
        }
        case 'function-call-result': {
          const result = notification as unknown as FunctionResult;
          clearTimeout(timers.get(result.function_call_id));
          timers.delete(result.function_call_id);
          functions.resolve(result.function_call_id, result);
          break;
        }
      }
    },
    dispose() {
      if (disposed) {
        return;
      }
      disposed = true;
      for (const unmount of mounts) {
        unmount();
      }
      for (const id of modelIds) {
        widgets.delete(id);
      }
      modelIds.clear();
      elements.entries.clear();
      for (const timer of timers.values()) {
        clearTimeout(timer);
      }
      timers.clear();
      for (const id of functions.requests.keys()) {
        functions.reject(id, new Error('The marimo runtime was replaced'));
      }
    },
  };
}
