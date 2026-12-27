/** Hands a received file to the browser's downloads (the Android app has its own, with the same export). */
export async function saveFile(name: string, bytes: Uint8Array): Promise<void> {
  // Always plain bytes, whatever the name says: the browser must save it, never show it as a page of this site.
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: "application/octet-stream" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.rel = "noopener";
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();
  link.remove();
  // Not at once: some browsers read the address after the click has returned.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
