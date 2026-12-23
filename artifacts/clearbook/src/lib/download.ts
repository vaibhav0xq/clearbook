import { apiFetch, apiUrl } from "@/lib/api";

/** Builds a file with the ledger engine and saves it. A plain link would ask the host, which has no ledger. */
export async function downloadFile(path: string, fallbackName: string): Promise<void> {
  const response = await apiFetch(apiUrl(path));
  if (!response.ok) {
    let message = `Download failed with status ${response.status}.`;
    try {
      const body = (await response.json()) as { message?: string };
      if (body?.message) message = body.message;
    } catch {
      // The error body was not JSON. The status message above stands.
    }
    throw new Error(message);
  }
  const blob = await response.blob();
  const disposition = response.headers.get("content-disposition") ?? "";
  const name = /filename="([^"]+)"/.exec(disposition)?.[1] ?? fallbackName;
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
