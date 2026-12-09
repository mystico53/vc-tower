"use client";

import { RowDetailDrawer } from "@/components/row-detail-drawer";
import { useRow } from "@/lib/firestore/useRow";

// Opens the firm drawer for a row known only by id (a deep link, a saved
// match result). The drawer needs a complete row to render, so it stays
// closed until the live row has loaded.
export function RowDrawerById({ rowId, onClose }: { rowId: string | null; onClose: () => void }) {
  const { row } = useRow(rowId);
  const ready = rowId !== null && row !== null && row.id === rowId;
  return (
    <RowDetailDrawer
      row={ready ? row : null}
      open={ready}
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      devMode={process.env.NODE_ENV !== "production"}
    />
  );
}
