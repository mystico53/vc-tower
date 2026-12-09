import { toast } from "sonner";
import type { User } from "firebase/auth";

export async function toggleFavorite(
  user: User,
  rowId: string,
  next: boolean,
): Promise<boolean> {
  try {
    const token = await user.getIdToken();
    const res = await fetch("/api/row/favorite", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ rowId, favorite: next }),
    });
    const body = (await res.json()) as { ok?: boolean; error?: string };
    if (!res.ok || !body.ok) {
      toast.error(`Favorite failed: ${body.error ?? `HTTP ${res.status}`}`);
      return false;
    }
    return true;
  } catch (e) {
    toast.error(`Favorite failed: ${(e as Error).message}`);
    return false;
  }
}
