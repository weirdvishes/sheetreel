// Client side of the phone-to-computer relay (see server/relay.ts).

export interface RelayInfo { relay: boolean; lan: string[] }

export async function relayInfo(): Promise<RelayInfo | null> {
  // Static hosting (GitHub Pages) has no relay server, so phone pairing is off there.
  if (import.meta.env.VITE_STATIC === '1') return null;
  try {
    const r = await fetch('/api/info', { cache: 'no-store' });
    if (!r.ok) return null;
    const j = await r.json();
    return j?.relay ? j : null;
  } catch {
    return null;
  }
}

export function newRoomCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => alphabet[b % alphabet.length]).join('');
}

/** Address the phone should open. Prefers the LAN address over localhost. */
export function phoneUrl(info: RelayInfo, room: string): string {
  const u = new URL(location.href);
  if (/^(localhost|127\.|::1|\[::1\])/.test(u.hostname) && info.lan[0]) u.hostname = info.lan[0];
  u.pathname = '/';
  u.search = `?room=${room}`;
  u.hash = '';
  return u.toString();
}

export interface RoomHandlers {
  onPeer?: (connected: boolean) => void;
  onPhoto?: (p: { id: string; sheetHint: number | null }) => void;
  onMessage?: (data: any) => void;
}

export function joinRoom(room: string, role: 'desk' | 'phone', h: RoomHandlers) {
  const es = new EventSource(`/api/relay/${room}/events?role=${role}`);
  es.addEventListener('peer', (e) => {
    const d = JSON.parse((e as MessageEvent).data);
    if (d.role !== role) h.onPeer?.(!!d.connected);
  });
  es.addEventListener('photo', (e) => h.onPhoto?.(JSON.parse((e as MessageEvent).data)));
  es.addEventListener('message', (e) => h.onMessage?.(JSON.parse((e as MessageEvent).data)));
  return {
    close: () => es.close(),
    async sendPhoto(blob: Blob, sheetHint: number | null) {
      const r = await fetch(`/api/relay/${room}/photo`, {
        method: 'POST', body: blob,
        headers: { 'content-type': blob.type || 'image/jpeg', ...(sheetHint !== null ? { 'x-sheet-hint': String(sheetHint) } : {}) },
      });
      if (!r.ok) throw new Error('Upload failed');
      return r.json() as Promise<{ id: string; delivered: boolean }>;
    },
    async fetchPhoto(id: string) {
      const r = await fetch(`/api/relay/${room}/photo/${id}`, { cache: 'no-store' });
      if (!r.ok) throw new Error('Photo no longer available');
      return r.blob();
    },
    async message(to: 'desk' | 'phone', data: unknown) {
      await fetch(`/api/relay/${room}/message`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ to, data }) });
    },
  };
}
