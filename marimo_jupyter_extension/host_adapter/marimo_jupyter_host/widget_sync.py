"""Mirror accepted browser widget inputs to other views of the same runtime."""

from marimo._messaging.notification import UIElementMessageNotification
from marimo._messaging.serde import serialize_kernel_message
from marimo._runtime.commands import UpdateUIElementCommand
from marimo._server.api.endpoints.ws.session_handler import SessionHandler
from marimo._session.extensions.types import EventAwareExtension
from marimo._session.model import ConnectionState


class WidgetValueRelay(EventAwareExtension):
    def on_received_command(self, session, request, from_consumer_id):
        # marimo checks permissions before issuing a command. Overlapping
        # HTTP requests can have several active relays for the same session.
        if (
            not isinstance(request, UpdateUIElementCommand)
            or from_consumer_id is None
            or session.extensions.get(WidgetValueRelay) is not self
        ):
            return

        # The host backend is itself a room consumer. Address only browser
        # sessions so widget values stay off the workspace-wide host stream.
        peers = [
            state.consumer
            for state in session.room.consumers.values()
            if isinstance(state.consumer, SessionHandler)
            and state.consumer.consumer_id != from_consumer_id
            and state.consumer.connection_state() == ConnectionState.OPEN
        ]
        if not peers:
            return

        # The host already retains the latest input in SessionView.ui_values
        # for reconnecting consumers. Each live peer gets one private update.
        for object_id, value in request.ids_and_values:
            notification = UIElementMessageNotification(
                ui_element=object_id,
                message={"type": "marimo-ui-value-update", "value": value},
            )
            message = serialize_kernel_message(notification)
            for peer in peers:
                peer.notify(message)
