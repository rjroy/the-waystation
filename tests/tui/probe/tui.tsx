import { Plugin } from "@opencode/plugin/tui";
import { createResource, Show } from "solid-js";
import { contract } from "./rpc.mjs";

const id = "waystation-tui-contract-probe";

export default Plugin.define({
  id,
  setup(context) {
    context.keymap.layer(() => ({
      mode: "global",
      commands: [{
        id: `${id}.open`,
        title: "Open work probe",
        palette: true,
        slash: { name: "work-probe" },
        run() { context.ui.panel.open(id); },
      }],
    }));
    const stopSidebar = context.ui.slot({
      append: "sidebar.content",
      render: () => <text>Sidebar probe</text>,
    });
    const stopPanel = context.ui.slot({
      append: "session.panel",
      render: (panel) => (
        <Show when={panel.name === id}>
          <Probe sessionID={panel.sessionID} presentation={panel.presentation} />
        </Show>
      ),
    });
    function Probe(props) {
      const [result] = createResource(
        () => [props.sessionID, context.data.session.get(props.sessionID)?.location],
        async ([sessionID, location]) => {
          if (!location) return "Missing session location";
          try {
            const data = await context.client.rpc(contract).work({ sessionID }, { location });
            return `RPC OK ${data.directory.split("/").at(-1)} ${data.sessionID} setup=${data.setupDirectory.split("/").at(-1)}`;
          } catch (error) {
            return `RPC error: ${error.message}`;
          }
        },
      );
      return (
        <box flexDirection="column">
          <text>Probe view: {props.presentation}</text>
          <text>{result() ?? "Probe loading"}</text>
        </box>
      );
    }
    return () => { stopPanel(); stopSidebar(); };
  },
});
