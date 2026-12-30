/** Turns a YouTube or Twitch link into an embeddable player address, or null if it isn't one. */
export function embedUrl(link: string, host = "localhost"): string | null {
  let u: URL;
  try {
    u = new URL(link.trim());
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  const site = u.hostname.replace(/^(www|m)\./, "");
  const parts = u.pathname.split("/").filter(Boolean);
  if (site === "youtu.be" || site === "youtube.com" || site === "youtube-nocookie.com") {
    const id = site === "youtu.be" ? parts[0] : (u.searchParams.get("v") ?? (["live", "embed"].includes(parts[0]) ? parts[1] : undefined));
    return id && /^[\w-]{6,20}$/.test(id) ? `https://www.youtube.com/embed/${id}?autoplay=1&mute=1&playsinline=1` : null;
  }
  if (site === "twitch.tv") {
    const channel = parts[0];
    return parts.length === 1 && /^\w{2,30}$/.test(channel)
      ? `https://player.twitch.tv/?channel=${channel}&parent=${encodeURIComponent(host)}&muted=true`
      : null;
  }
  return null;
}
