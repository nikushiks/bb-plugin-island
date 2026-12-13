// BB Island frontend: only the remote Harness Lock card. The notch UI is the native Swift helper.
import { definePluginApp } from "@get-bb/plugin-sdk/app";
import { RemoteApproveCard } from "./app/remote-approve-card.tsx";

export default definePluginApp((app) => {
  app.slots.pendingInteraction({ id: "harness-lock-remote", component: RemoteApproveCard });
});
