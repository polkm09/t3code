import type { LocalApi } from "@t3tools/contracts";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { msg } from "gt-react";

import { requestConfirmDialog } from "./confirmDialog";
import { m } from "./i18n/messages";

export async function confirmThreadDeletion(api: LocalApi, message: string, scratch: boolean) {
  let deleteScratchDirectory = false;
  return settlePromise(async () => {
    const confirmed = scratch
      ? await requestConfirmDialog(message, {
          variant: "destructive",
          checkbox: {
            label: m(msg("Also delete generated files in the scratch folder")),
            onConfirmed: (checked) => {
              deleteScratchDirectory = checked;
            },
          },
        })
      : await api.dialogs.confirm(message, { variant: "destructive" });
    return confirmed ? { deleteScratchDirectory } : null;
  });
}
