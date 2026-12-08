import express from "express";
import { createServer } from "http";
import path from "path";
import { fileURLToPath } from "url";
import fs from "fs";

const rootDir = process.cwd();

const BACKUPS_DIR = path.join(rootDir, "backups");
const DATA_DIR = path.join(rootDir, "data_store");
const OUTLETS_FILE = path.join(DATA_DIR, "outlets.json");
const SYSTEM_CONFIG_FILE = path.join(DATA_DIR, "system_config.json");
const PRESENCE_FILE = path.join(DATA_DIR, "presence_users.json");
const NOTIFICATIONS_FILE = path.join(DATA_DIR, "notifications.json");
const CHAT_FILE = path.join(DATA_DIR, "chat_messages.json");

// Ensure directories exist
try {
  if (!fs.existsSync(BACKUPS_DIR)) {
    fs.mkdirSync(BACKUPS_DIR, { recursive: true });
  }
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
} catch (e) {
  console.warn("Could not create storage directories:", e);
}

const DEFAULT_SYNC_OUTLETS = [
  { id: 'SH CIPETE', name: 'SH CIPETE', area: 'JAKARTA', type: 'REGULAR OUTLET' },
  { id: 'SH KEMANG', name: 'SH KEMANG', area: 'JAKARTA', type: 'REGULAR OUTLET' },
  { id: 'SH LEBAK BULUS', name: 'SH LEBAK BULUS', area: 'JAKARTA', type: 'REGULAR OUTLET' },
  { id: 'SH ALAM SUTERA', name: 'SH ALAM SUTERA', area: 'TANGGERANG', type: 'PRIME OUTLET' },
  { id: 'SH BINTARO', name: 'SH BINTARO', area: 'TANGGERANG', type: 'REGULAR OUTLET' },
  { id: 'SH THE BARN', name: 'SH THE BARN', area: 'TANGGERANG', type: 'PRIME OUTLET' },
  { id: 'SH BEKASI', name: 'SH BEKASI', area: 'BEKASI', type: 'REGULAR OUTLET' },
  { id: 'SH CIBUBUR', name: 'SH CIBUBUR', area: 'BEKASI', type: 'REGULAR OUTLET' }
];

let outletsMemoryCache: Record<string, any> | null = null;
let outletsVersion = Date.now();
let outletsETag = `"${outletsVersion.toString(36)}"`;

function normalizeServerOutletId(rawId: string): string {
  const raw = (rawId || '').trim().toUpperCase().replace(/\s+/g, ' ');
  if (!raw) return '';
  if (raw === 'SH ALSUT' || raw === 'ALSUT' || raw === 'ALAM SUTERA' || raw === 'SH ALAM SUTERA') return 'SH ALAM SUTERA';
  if (raw === 'BARN' || raw === 'THE BARN' || raw === 'SH BARN' || raw === 'SH THE BARN') return 'SH THE BARN';
  if (raw === 'CIPETE' || raw === 'SH CIPETE') return 'SH CIPETE';
  if (raw === 'KEMANG' || raw === 'SH KEMANG') return 'SH KEMANG';
  if (raw === 'LEBAK BULUS' || raw === 'SH LEBAK BULUS') return 'SH LEBAK BULUS';
  if (raw === 'BINTARO' || raw === 'SH BINTARO') return 'SH BINTARO';
  if (raw === 'BEKASI' || raw === 'SH BEKASI') return 'SH BEKASI';
  if (raw === 'CIBUBUR' || raw === 'SH CIBUBUR') return 'SH CIBUBUR';

  const rawWithoutSH = raw.replace(/^SH\s+/, '').trim();
  const knownDefault = DEFAULT_SYNC_OUTLETS.find(o =>
    o.name.toUpperCase() === raw ||
    (rawWithoutSH && o.name.toUpperCase().replace(/^SH\s+/, '').trim() === rawWithoutSH)
  );
  if (knownDefault) return knownDefault.name;
  return raw;
}

function canonicalizeOutletsMap(rawData: Record<string, any>): Record<string, any> {
  const cleanMap: Record<string, any> = {};
  if (!rawData || typeof rawData !== 'object') return cleanMap;

  Object.entries(rawData).forEach(([key, val]) => {
    if (!val || typeof val !== 'object') return;
    const canonKey = normalizeServerOutletId(key);
    if (!canonKey) return;

    const existing = cleanMap[canonKey];
    const existingTs = existing?.updatedAt ? Date.parse(existing.updatedAt) || 0 : 0;
    const incomingTs = val?.updatedAt ? Date.parse(val.updatedAt) || 0 : 0;

    if (!existing || incomingTs >= existingTs) {
      cleanMap[canonKey] = JSON.parse(JSON.stringify(val));
    }
  });

  return cleanMap;
}

function readOutletsData(): Record<string, any> {
  if (outletsMemoryCache) {
    return outletsMemoryCache;
  }
  try {
    if (fs.existsSync(OUTLETS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(OUTLETS_FILE, "utf-8"));
      outletsMemoryCache = canonicalizeOutletsMap(parsed);
      return outletsMemoryCache!;
    }
  } catch (err) {
    console.warn("Failed reading outlets.json:", err);
  }
  outletsMemoryCache = {};
  return outletsMemoryCache;
}

function writeOutletsData(data: Record<string, any>) {
  const canonicalData = canonicalizeOutletsMap(data);
  outletsMemoryCache = canonicalData;
  outletsVersion = Date.now();
  outletsETag = `"${outletsVersion.toString(36)}"`;
  try {
    const tempFile = `${OUTLETS_FILE}.tmp`;
    fs.writeFileSync(tempFile, JSON.stringify(canonicalData, null, 2), "utf-8");
    fs.renameSync(tempFile, OUTLETS_FILE);
  } catch (err) {
    console.error("Failed writing outlets.json:", err);
  }
}

const PROTECTED_SHARED_ARRAY_KEYS = new Set([
  'staffList',
  'leaveRecords',
  'guestComplaints',
  'affiliateHistory',
  'logisticItems',
  'peminjamanRecords'
]);

function mergeOutletMonth(existingMonth: any, incomingMonth: any, authoritativeSubmit = false): any {
  if (!existingMonth || typeof existingMonth !== 'object') return incomingMonth;
  if (!incomingMonth || typeof incomingMonth !== 'object') return existingMonth;

  const result = { ...existingMonth };

  Object.entries(incomingMonth).forEach(([key, incomingVal]) => {
    if (incomingVal === undefined) return;

    const existingVal = existingMonth[key];

    if (existingVal === undefined || existingVal === null) {
      result[key] = incomingVal;
      return;
    }

    if (Array.isArray(incomingVal)) {
      if (
        PROTECTED_SHARED_ARRAY_KEYS.has(key) &&
        incomingVal.length === 0 &&
        Array.isArray(existingVal) &&
        existingVal.length > 0
      ) {
        result[key] = existingVal;
      } else if (authoritativeSubmit || incomingVal.length > 0 || !Array.isArray(existingVal) || existingVal.length === 0) {
        result[key] = incomingVal;
      } else {
        result[key] = existingVal;
      }
      return;
    }

    if (
      typeof incomingVal === 'object' && !Array.isArray(incomingVal) &&
      typeof existingVal === 'object' && !Array.isArray(existingVal)
    ) {
      if (authoritativeSubmit) {
        result[key] = incomingVal;
        return;
      }
      const mergedSub: Record<string, any> = { ...existingVal };
      Object.entries(incomingVal).forEach(([subKey, subVal]) => {
        if (subVal !== undefined) {
          if (
            subVal && typeof subVal === 'object' && !Array.isArray(subVal) &&
            mergedSub[subKey] && typeof mergedSub[subKey] === 'object' && !Array.isArray(mergedSub[subKey])
          ) {
            mergedSub[subKey] = { ...mergedSub[subKey], ...subVal };
          } else {
            mergedSub[subKey] = subVal;
          }
        }
      });
      result[key] = mergedSub;
      return;
    }

    result[key] = incomingVal;
  });

  return result;
}

let systemConfigCache: any = null;
let systemConfigVersion = Date.now();
let systemConfigETag = `"sc_${systemConfigVersion.toString(36)}"`;

function readSystemConfig(): any {
  if (systemConfigCache) return systemConfigCache;
  try {
    if (fs.existsSync(SYSTEM_CONFIG_FILE)) {
      systemConfigCache = JSON.parse(fs.readFileSync(SYSTEM_CONFIG_FILE, "utf-8"));
      return systemConfigCache;
    }
  } catch (err) {
    console.warn("Failed reading system_config.json:", err);
  }
  systemConfigCache = {
    outlets: DEFAULT_SYNC_OUTLETS,
    maxDailyInputs: 2500,
    onlineTimeLimit: 1440,
    maxOnlineUsers: 10,
    updatedAt: new Date().toISOString()
  };
  return systemConfigCache;
}

function writeSystemConfig(data: any) {
  systemConfigCache = data;
  systemConfigVersion = Date.now();
  systemConfigETag = `"sc_${systemConfigVersion.toString(36)}"`;
  try {
    const tempFile = `${SYSTEM_CONFIG_FILE}.tmp`;
    fs.writeFileSync(tempFile, JSON.stringify(data, null, 2), "utf-8");
    fs.renameSync(tempFile, SYSTEM_CONFIG_FILE);
  } catch (err) {
    console.error("Failed writing system_config.json:", err);
  }
}

let notificationsCache: any[] | null = null;
let notificationsVersion = Date.now();
let notificationsETag = `"nt_${notificationsVersion.toString(36)}"`;

function readNotifications(): any[] {
  if (notificationsCache) return notificationsCache;
  try {
    if (fs.existsSync(NOTIFICATIONS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(NOTIFICATIONS_FILE, "utf-8"));
      if (Array.isArray(parsed)) {
        notificationsCache = parsed;
        return notificationsCache;
      }
    }
  } catch (err) {
    console.warn("Failed reading notifications.json:", err);
  }
  notificationsCache = [];
  return notificationsCache;
}

function writeNotifications(list: any[]) {
  notificationsCache = list;
  notificationsVersion = Date.now();
  notificationsETag = `"nt_${notificationsVersion.toString(36)}"`;
  try {
    const tempFile = `${NOTIFICATIONS_FILE}.tmp`;
    fs.writeFileSync(tempFile, JSON.stringify(list, null, 2), "utf-8");
    fs.renameSync(tempFile, NOTIFICATIONS_FILE);
  } catch (err) {
    console.error("Failed writing notifications.json:", err);
  }
}

let chatMessagesCache: any[] | null = null;
let chatMessagesVersion = Date.now();
let chatMessagesETag = `"ch_${chatMessagesVersion.toString(36)}"`;

function readChatMessages(): any[] {
  if (chatMessagesCache) return chatMessagesCache;
  try {
    if (fs.existsSync(CHAT_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(CHAT_FILE, "utf-8"));
      if (Array.isArray(parsed)) {
        chatMessagesCache = parsed;
        return chatMessagesCache;
      }
    }
  } catch (err) {
    console.warn("Failed reading chat_messages.json:", err);
  }
  chatMessagesCache = [];
  return chatMessagesCache;
}

function writeChatMessages(list: any[]) {
  chatMessagesCache = list;
  chatMessagesVersion = Date.now();
  chatMessagesETag = `"ch_${chatMessagesVersion.toString(36)}"`;
  try {
    const tempFile = `${CHAT_FILE}.tmp`;
    fs.writeFileSync(tempFile, JSON.stringify(list, null, 2), "utf-8");
    fs.renameSync(tempFile, CHAT_FILE);
  } catch (err) {
    console.error("Failed writing chat_messages.json:", err);
  }
}

async function startServer() {
  const app = express();
  const httpServer = createServer(app);

  // In the development sandbox, DEFAULT_APP_PORT is 3000 behind nginx reverse proxy.
  // When deployed live to Cloud Run, Cloud Run sets PORT (usually 8080) and checks health on that port.
  const PORT = process.env.DEFAULT_APP_PORT
    ? parseInt(process.env.DEFAULT_APP_PORT, 10)
    : (process.env.PORT ? parseInt(process.env.PORT, 10) : 3000);

  app.use(express.json({ limit: '50mb' }));
  app.use(express.text({ type: ['text/*', 'application/json'], limit: '10mb' }));
  app.use(express.urlencoded({ extended: true, limit: '50mb' }));

  // Health checks for Cloud Run & monitoring probes
  app.get(["/api/health", "/health", "/healthz", "/_health"], (_req, res) => {
    res.status(200).json({ status: "ok" });
  });

  // In-memory & persisted presence tracker + strict session lock enforcement
  interface ServerPresenceEntry {
    uid: string;
    email: string;
    outlet: string;
    tabSessionId?: string;
    lastSeen: string;
    lastOfflineAt?: string;
    status?: 'ONLINE' | 'OFFLINE';
    timestamp: number;
    photoURL?: string;
    displayName?: string;
  }

  interface ServerPresenceEvent {
    id: string;
    type: 'LOGIN' | 'LOGOUT';
    email: string;
    displayName: string;
    outlet: string;
    photoURL?: string;
    timestamp: number;
  }

  const activePresenceUsers = new Map<string, ServerPresenceEntry>();
  const knownPresenceDirectory = new Map<string, ServerPresenceEntry>();
  const presenceEvents: ServerPresenceEvent[] = [];
  let presenceEventSeq = 0;

  const isPublicOrNonOutlet = (outletName?: string): boolean => {
    const raw = (outletName || '').trim().toUpperCase();
    return !raw || raw === 'ALL' || raw === 'SEMUA OUTLET' || raw === 'REGIONAL VIEW' || raw === 'HALAMAN LOGIN';
  };

  const isSameTabSession = (entry: ServerPresenceEntry, tabSessionId?: string, key?: string): boolean => {
    if (tabSessionId && entry.tabSessionId) {
      return entry.tabSessionId === tabSessionId;
    }
    if (key && entry.uid) {
      return entry.uid === key;
    }
    return false;
  };

  const findLockConflict = (
    cleanEmail: string,
    canonicalOutlet: string,
    tabSessionId?: string,
    key?: string
  ): { code: 'EMAIL_IN_USE' | 'OUTLET_IN_USE'; message: string; holder: ServerPresenceEntry } | null => {
    for (const entry of activePresenceUsers.values()) {
      if (isSameTabSession(entry, tabSessionId, key)) continue;
      const entryEmail = (entry.email || '').toLowerCase().trim();
      if (cleanEmail && !cleanEmail.endsWith('@guest.local') && entryEmail === cleanEmail) {
        return {
          code: 'EMAIL_IN_USE',
          message: `Email ${cleanEmail} sedang aktif digunakan pada sesi lain (${entry.outlet || 'Aplikasi'}). Satu email hanya boleh login 1x secara bersamaan.`,
          holder: entry
        };
      }
      if (!isPublicOrNonOutlet(canonicalOutlet)) {
        const entryOutlet = normalizeServerOutletId(entry.outlet);
        if (entryOutlet && entryOutlet === canonicalOutlet) {
          return {
            code: 'OUTLET_IN_USE',
            message: `Outlet ${canonicalOutlet} sedang dibuka oleh user lain (${entry.displayName || entry.email}). Satu outlet hanya dapat diakses 1 user dalam satu waktu.`,
            holder: entry
          };
        }
      }
    }
    return null;
  };

  // Load previously known users (mark all as OFFLINE on server boot until heartbeat arrives)
  try {
    if (fs.existsSync(PRESENCE_FILE)) {
      const savedList = JSON.parse(fs.readFileSync(PRESENCE_FILE, "utf-8"));
      if (Array.isArray(savedList)) {
        savedList.forEach((item: any) => {
          const cleanEmail = (item?.email || '').toLowerCase().trim();
          if (cleanEmail) {
            knownPresenceDirectory.set(cleanEmail, {
              uid: item.uid || cleanEmail,
              email: cleanEmail,
              outlet: item.outlet || 'SEMUA OUTLET',
              photoURL: item.photoURL || '',
              displayName: item.displayName || cleanEmail.split('@')[0],
              lastSeen: item.lastSeen || new Date().toISOString(),
              lastOfflineAt: item.lastOfflineAt || item.lastSeen || new Date().toISOString(),
              status: 'OFFLINE',
              timestamp: Number(item.timestamp) || Date.now()
            });
          }
        });
      }
    }
  } catch (err) {
    console.warn("Failed loading presence_users.json:", err);
  }

  let presenceWriteTimer: ReturnType<typeof setTimeout> | null = null;
  const schedulePresenceSave = () => {
    if (presenceWriteTimer) return;
    presenceWriteTimer = setTimeout(() => {
      presenceWriteTimer = null;
      try {
        const list = Array.from(knownPresenceDirectory.values())
          .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0))
          .slice(0, 100);
        const tmp = `${PRESENCE_FILE}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(list, null, 2), "utf-8");
        fs.renameSync(tmp, PRESENCE_FILE);
      } catch (err) {
        console.warn("Failed saving presence_users.json:", err);
      }
    }, 1000);
  };

  const pushPresenceEvent = (
    type: 'LOGIN' | 'LOGOUT',
    entry: { email: string; displayName?: string; outlet?: string; photoURL?: string },
    now: number
  ) => {
    const cleanEmail = (entry.email || '').toLowerCase().trim();
    if (!cleanEmail) return;
    presenceEventSeq += 1;
    presenceEvents.push({
      id: `${type}_${cleanEmail}_${now}_${presenceEventSeq}`,
      type,
      email: cleanEmail,
      displayName: entry.displayName || cleanEmail.split('@')[0],
      outlet: entry.outlet || 'SEMUA OUTLET',
      photoURL: entry.photoURL || '',
      timestamp: now
    });
    const eventCutoff = now - 3 * 60 * 1000;
    while (presenceEvents.length > 60 || (presenceEvents.length > 0 && presenceEvents[0].timestamp < eventCutoff)) {
      presenceEvents.shift();
    }
  };

  const hasActiveEmailSession = (cleanEmail: string): boolean => {
    let found = false;
    activePresenceUsers.forEach((u) => {
      if ((u.email || '').toLowerCase().trim() === cleanEmail) {
        found = true;
      }
    });
    return found;
  };

  const markDirectoryOffline = (entry: ServerPresenceEntry, now: number) => {
    const cleanEmail = (entry.email || '').toLowerCase().trim();
    if (!cleanEmail) return;
    const prev = knownPresenceDirectory.get(cleanEmail);
    knownPresenceDirectory.set(cleanEmail, {
      ...(prev || entry),
      uid: entry.uid || prev?.uid || cleanEmail,
      email: cleanEmail,
      displayName: entry.displayName || prev?.displayName || cleanEmail.split('@')[0],
      outlet: entry.outlet || prev?.outlet || 'SEMUA OUTLET',
      photoURL: entry.photoURL || prev?.photoURL || '',
      lastSeen: entry.lastSeen || prev?.lastSeen || new Date(now).toISOString(),
      lastOfflineAt: new Date(now).toISOString(),
      status: 'OFFLINE',
      timestamp: now
    });
    schedulePresenceSave();
  };

  const pruneExpiredPresence = (now: number) => {
    const cutoff = now - 25 * 1000;
    const expiredByEmail = new Map<string, ServerPresenceEntry>();

    activePresenceUsers.forEach((user, key) => {
      if (user.timestamp <= cutoff) {
        const cleanEmail = (user.email || '').toLowerCase().trim();
        if (cleanEmail) {
          expiredByEmail.set(cleanEmail, user);
        }
        activePresenceUsers.delete(key);
      }
    });

    expiredByEmail.forEach((lastEntry, cleanEmail) => {
      if (!hasActiveEmailSession(cleanEmail)) {
        markDirectoryOffline(lastEntry, now);
        pushPresenceEvent('LOGOUT', lastEntry, now);
      }
    });
  };

  app.post("/api/presence/claim", (req, res) => {
    try {
      let body = req.body || {};
      if (typeof body === 'string') {
        try { body = JSON.parse(body); } catch {}
      }
      const now = Date.now();
      pruneExpiredPresence(now);

      const { uid, email, outlet, tabSessionId, photoURL, displayName } = body;
      const cleanEmail = (email || '').toLowerCase().trim();
      const canonicalOutlet = isPublicOrNonOutlet(outlet) ? (outlet || 'REGIONAL VIEW') : normalizeServerOutletId(outlet);
      const cleanTabId = (tabSessionId || '').trim();
      const key = cleanTabId || uid || cleanEmail || 'anonymous';

      if (!cleanEmail || !cleanEmail.includes('@')) {
        return res.status(400).json({ success: false, code: 'INVALID_EMAIL', message: 'Email tidak valid.' });
      }
      if (!canonicalOutlet || canonicalOutlet === 'HALAMAN LOGIN') {
        return res.status(400).json({ success: false, code: 'INVALID_OUTLET', message: 'Outlet harus dipilih.' });
      }

      const conflict = findLockConflict(cleanEmail, canonicalOutlet, cleanTabId, key);
      if (conflict) {
        return res.status(409).json({
          success: false,
          code: conflict.code,
          message: conflict.message,
          holder: {
            email: conflict.holder.email,
            displayName: conflict.holder.displayName,
            outlet: conflict.holder.outlet
          }
        });
      }

      const alreadyOnline = hasActiveEmailSession(cleanEmail);
      const existingDir = knownPresenceDirectory.get(cleanEmail);
      const entry: ServerPresenceEntry = {
        uid: uid || key,
        email: cleanEmail,
        outlet: canonicalOutlet,
        tabSessionId: cleanTabId || key,
        photoURL: photoURL || existingDir?.photoURL || '',
        displayName: displayName || existingDir?.displayName || cleanEmail.split('@')[0],
        lastSeen: new Date(now).toISOString(),
        status: 'ONLINE',
        timestamp: now
      };
      activePresenceUsers.set(key, entry);
      knownPresenceDirectory.set(cleanEmail, entry);
      schedulePresenceSave();
      if (!alreadyOnline) {
        pushPresenceEvent('LOGIN', entry, now);
      }

      res.json({ success: true, entry });
    } catch {
      res.status(500).json({ success: false, error: "Failed to claim presence lock" });
    }
  });

  app.post("/api/presence", (req, res) => {
    try {
      let body = req.body || {};
      if (typeof body === 'string') {
        try { body = JSON.parse(body); } catch {}
      }
      const now = Date.now();
      pruneExpiredPresence(now);

      const { uid, email, outlet, tabSessionId, photoURL, displayName } = body;
      const cleanEmail = (email || '').toLowerCase().trim();
      const canonicalOutlet = isPublicOrNonOutlet(outlet) ? (outlet || 'REGIONAL VIEW') : normalizeServerOutletId(outlet);
      const cleanTabId = (tabSessionId || '').trim();
      const key = cleanTabId || uid || cleanEmail || 'anonymous';
      if (key && cleanEmail) {
        const conflict = findLockConflict(cleanEmail, canonicalOutlet, cleanTabId, key);
        if (conflict) {
          return res.status(409).json({
            success: false,
            code: 'SESSION_EVICTED',
            conflictCode: conflict.code,
            message: conflict.message,
            holder: {
              email: conflict.holder.email,
              displayName: conflict.holder.displayName,
              outlet: conflict.holder.outlet
            }
          });
        }

        const alreadyOnline = hasActiveEmailSession(cleanEmail);
        const existingDir = knownPresenceDirectory.get(cleanEmail);
        const entry: ServerPresenceEntry = {
          uid: uid || key,
          email: cleanEmail,
          outlet: canonicalOutlet || existingDir?.outlet || 'SEMUA OUTLET',
          tabSessionId: cleanTabId || key,
          photoURL: photoURL || existingDir?.photoURL || '',
          displayName: displayName || existingDir?.displayName || (cleanEmail ? cleanEmail.split('@')[0] : 'User'),
          lastSeen: new Date(now).toISOString(),
          status: 'ONLINE',
          timestamp: now
        };
        activePresenceUsers.set(key, entry);
        knownPresenceDirectory.set(cleanEmail, entry);
        schedulePresenceSave();
        if (!alreadyOnline) {
          pushPresenceEvent('LOGIN', entry, now);
        }
      }
      res.json({ success: true });
    } catch {
      res.status(500).json({ error: "Failed to update presence" });
    }
  });

  // Logout / Keluar: Langsung pindahkan user dari Online menjadi Offline dan lepaskan kunci outlet/email saat itu juga
  const removeUserPresence = (req: any, res: any) => {
    try {
      let body = req.body || {};
      if (typeof body === 'string') {
        try { body = JSON.parse(body); } catch {}
      }
      const now = Date.now();
      pruneExpiredPresence(now);

      const query = req.query || {};
      const targetEmail = (body.email || query.email || '').toLowerCase().trim();
      const targetUid = (body.uid || query.uid || '').trim();
      const targetTabId = (body.tabSessionId || query.tabSessionId || '').trim();
      const logoutAll = body.logoutAll === true || query.logoutAll === 'true';

      const keysToDelete: string[] = [];
      const removedByEmail = new Map<string, ServerPresenceEntry>();

      activePresenceUsers.forEach((user, key) => {
        const uEmail = (user.email || '').toLowerCase().trim();
        const uUid = (user.uid || '').trim();
        const uTab = (user.tabSessionId || '').trim();
        const matchesTab = Boolean(targetTabId && (key === targetTabId || uTab === targetTabId));
        const matchesUid = Boolean(targetUid && (key === targetUid || uUid === targetUid));
        const matchesEmail = Boolean(targetEmail && (uEmail === targetEmail || key === targetEmail));

        if (logoutAll ? (matchesTab || matchesUid || matchesEmail) : (matchesTab || matchesUid || (!targetTabId && !targetUid && matchesEmail))) {
          keysToDelete.push(key);
          if (uEmail) {
            removedByEmail.set(uEmail, user);
          }
        }
      });

      keysToDelete.forEach(k => activePresenceUsers.delete(k));

      removedByEmail.forEach((removedEntry, cleanEmail) => {
        if (!hasActiveEmailSession(cleanEmail)) {
          markDirectoryOffline(removedEntry, now);
          pushPresenceEvent('LOGOUT', removedEntry, now);
        }
      });

      res.json({ success: true, removedCount: keysToDelete.length, remaining: activePresenceUsers.size });
    } catch {
      res.status(500).json({ error: "Failed to clear presence" });
    }
  };

  app.post("/api/presence/logout", removeUserPresence);
  app.get("/api/presence/logout", removeUserPresence);
  app.delete("/api/presence", removeUserPresence);

  app.get("/api/presence", (_req, res) => {
    try {
      const now = Date.now();
      pruneExpiredPresence(now);

      const activeList: ServerPresenceEntry[] = [];
      const onlineEmails = new Set<string>();

      activePresenceUsers.forEach((user, key) => {
        const emailKey = (user.email || key).toLowerCase().trim();
        if (!onlineEmails.has(emailKey)) {
          onlineEmails.add(emailKey);
          activeList.push({ ...user, status: 'ONLINE' });
        }
      });

      const offlineList: ServerPresenceEntry[] = [];
      knownPresenceDirectory.forEach((dirUser, emailKey) => {
        if (!onlineEmails.has(emailKey)) {
          offlineList.push({ ...dirUser, status: 'OFFLINE' });
        }
      });

      activeList.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
      offlineList.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));

      const eventCutoff = now - 2 * 60 * 1000;
      const recentEvents = presenceEvents.filter(ev => ev.timestamp >= eventCutoff);

      res.json({
        success: true,
        users: activeList,
        offlineUsers: offlineList,
        events: recentEvents
      });
    } catch {
      res.status(500).json({ error: "Failed to get presence" });
    }
  });

  // --- Server-Sent Events (SSE) for Instant Multi-User Updates After Submit ---
  const syncSseClients = new Set<express.Response>();
  const broadcastSyncEvent = (eventName: string, payload: Record<string, any>) => {
    const serialized = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    syncSseClients.forEach((clientRes) => {
      try {
        clientRes.write(serialized);
      } catch {
        syncSseClients.delete(clientRes);
      }
    });
  };

  app.get("/api/sync/stream", (req, res) => {
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();

    res.write(`event: connected\ndata: ${JSON.stringify({
      ok: true,
      version: outletsVersion,
      outletsETag,
      systemConfigETag,
      notificationsETag,
      chatMessagesETag
    })}\n\n`);
    syncSseClients.add(res);

    const keepAlive = setInterval(() => {
      try {
        res.write(`: keep-alive\n\n`);
      } catch {
        clearInterval(keepAlive);
        syncSseClients.delete(res);
      }
    }, 25000);

    req.on("close", () => {
      clearInterval(keepAlive);
      syncSseClients.delete(res);
    });
  });

  // --- Real-time High-Availability Cross-Device Sync API ---
  // Guarantees all connected users (PC, mobile, tablet) and Regional Page stay in sync right after Submit
  app.get("/api/sync/all-outlets", (req, res) => {
    try {
      const clientETag = req.headers['if-none-match'];
      if (clientETag && clientETag === outletsETag) {
        return res.status(304).end();
      }
      res.setHeader('ETag', outletsETag);
      res.setHeader('Cache-Control', 'no-cache, must-revalidate');
      const outlets = readOutletsData();
      const activeOutlets: Record<string, any> = {};
      Object.entries(outlets).forEach(([key, val]) => {
        if (val && !val.isDeleted) {
          activeOutlets[key] = val;
        }
      });
      res.json({ success: true, outlets: activeOutlets });
    } catch (error) {
      console.error("Error reading all outlets:", error);
      res.status(500).json({ error: "Failed to read outlets" });
    }
  });

  app.get("/api/sync/outlet/:outletId", (req, res) => {
    try {
      const canonicalId = normalizeServerOutletId(req.params.outletId);
      const outlets = readOutletsData();
      const found = canonicalId ? outlets[canonicalId] : null;
      const currentOutlet = (found && !found.isDeleted) ? JSON.parse(JSON.stringify(found)) : null;
      const outletTag = currentOutlet?.updatedAt ? `"${new Date(currentOutlet.updatedAt).getTime().toString(36)}"` : outletsETag;

      const clientETag = req.headers['if-none-match'];
      if (clientETag && clientETag === outletTag) {
        return res.status(304).end();
      }

      res.setHeader('ETag', outletTag);
      res.setHeader('Cache-Control', 'no-cache, must-revalidate');
      res.json({ success: true, outlet: currentOutlet });
    } catch (error) {
      console.error(`Error reading outlet ${req.params.outletId}:`, error);
      res.status(500).json({ error: "Failed to read outlet" });
    }
  });

  app.post("/api/sync/outlet/:outletId", (req, res) => {
    try {
      const canonicalId = normalizeServerOutletId(req.params.outletId);
      if (!canonicalId || canonicalId === 'ALL' || canonicalId === 'SEMUA OUTLET') {
        return res.status(400).json({ error: "Invalid outletId" });
      }
      const { data, email, extraGlobal, authoritativeSubmit, sourceTabId, featureName } = req.body || {};
      const isAuthoritative = authoritativeSubmit === true;
      const outlets = readOutletsData();
      const existing = outlets[canonicalId]
        ? JSON.parse(JSON.stringify(outlets[canonicalId]))
        : { monthlyData: {} };
      const existingMonthly = { ...(existing.monthlyData || {}) };

      if (data && typeof data === 'object') {
        Object.entries(data).forEach(([mKey, mVal]) => {
          // Only store clean numeric month keys 0..11 in monthlyData!
          const mNum = parseInt(mKey, 10);
          if (!isNaN(mNum) && mNum >= 0 && mNum <= 11 && mVal && typeof mVal === 'object') {
            // Strip any nested monthlyData or invalid keys
            const { monthlyData: _ignored, ...cleanMonth } = mVal as any;
            if (Array.isArray(cleanMonth.staffList)) {
              cleanMonth.staffList = cleanMonth.staffList.filter(
                (s: any) => s && (!s.outlet || normalizeServerOutletId(s.outlet) === canonicalId)
              );
            }
            existingMonthly[mKey] = mergeOutletMonth(existingMonthly[mKey], cleanMonth, isAuthoritative);
          }
        });
      }

      // Propagate top-level global fields across all outlet features
      if (extraGlobal && typeof extraGlobal === 'object') {
        const allowedGlobals = [
          'staffList', 'leaveRecords', 'dailyOvertime', 'weeklyOvertime', 'dailyAttendance',
          'dailyExternalAudit', 'dailyCPA', 'dailyGSI', 'guestComplaints', 'affiliateHistory',
          'manpowerData', 'logisticItems', 'logisticBeginningStocks', 'dailyLogisticRecords',
          'peminjamanRecords', 'logisticPeriodPrices', 'monthlyCogsData', 'customSuppliers',
          'promoSettings', 'bankingPromos', 'dailyStrategy', 'dailyVoidBills',
          'dailyOperationalIssues', 'operationalIssues', 'dailySpk3Records', 'spk3Records',
          'dailyComplimentaryLedger', 'dailyGuestSatisfaction', 'dailyCityLedger',
          'dailyGasLedger', 'dailyChemicalLedger', 'dailyCommodityLedger',
          'dailyMainStoreLedger', 'dailyMainKitchenLedger', 'dailyCashLedger',
          'dailySukandaLedger', 'dailyTgifLedger', 'dailySaungKubilLedger',
          'dailyEverestLedger', 'dailyIkigaiLedger', 'dailyPanfilaLedger',
          'dailyKebunkuLedger', 'dailyTargets', 'dailySales', 'dailyRecording',
          'googleReview', 'dailyGoogleReview', 'dailyQA', 'energyCost'
        ];
        allowedGlobals.forEach(gKey => {
          if (extraGlobal[gKey] !== undefined) {
            let incomingGVal = extraGlobal[gKey];
            if (gKey === 'staffList' && Array.isArray(incomingGVal)) {
              incomingGVal = incomingGVal.filter(
                (s: any) => s && (!s.outlet || normalizeServerOutletId(s.outlet) === canonicalId)
              );
            }
            if (isAuthoritative) {
              existing[gKey] = incomingGVal;
            } else if (
              incomingGVal && typeof incomingGVal === 'object' && !Array.isArray(incomingGVal) &&
              existing[gKey] && typeof existing[gKey] === 'object' && !Array.isArray(existing[gKey])
            ) {
              existing[gKey] = { ...existing[gKey], ...incomingGVal };
            } else {
              existing[gKey] = incomingGVal;
            }
          }
        });
      }

      // Consolidate dailyGSI across all months and root
      const consolidatedGSI: Record<string, any> = {
        ...(existing.dailyGSI && typeof existing.dailyGSI === 'object' ? existing.dailyGSI : {})
      };
      if (extraGlobal?.dailyGSI && typeof extraGlobal.dailyGSI === 'object') {
        Object.assign(consolidatedGSI, extraGlobal.dailyGSI);
      }
      Object.values(existingMonthly).forEach((mObj: any) => {
        if (mObj?.dailyGSI && typeof mObj.dailyGSI === 'object') {
          Object.assign(consolidatedGSI, mObj.dailyGSI);
        }
      });
      existing.dailyGSI = consolidatedGSI;

      // Also ensure each month has the consolidated dailyGSI for its dates
      Object.entries(existingMonthly).forEach(([mKey, mObj]: [string, any]) => {
        if (mObj && typeof mObj === 'object') {
          existingMonthly[mKey] = {
            ...mObj,
            dailyGSI: {
              ...consolidatedGSI,
              ...(mObj.dailyGSI || {})
            }
          };
        }
      });

      // Consolidate & replicate manpowerData across all months (scoped strictly to this outlet)
      if (existing.manpowerData && typeof existing.manpowerData === 'object') {
        Object.entries(existingMonthly).forEach(([mKey, mObj]: [string, any]) => {
          if (mObj && typeof mObj === 'object') {
            existingMonthly[mKey] = {
              ...mObj,
              manpowerData: {
                ...(existing.manpowerData || {}),
                ...(mObj.manpowerData || {})
              }
            };
          }
        });
      }

      existing.outlet = canonicalId;
      existing.monthlyData = existingMonthly;
      existing.isDeleted = false;
      existing.updatedAt = new Date().toISOString();
      existing.lastUpdatedBy = (email || 'outlet-sync').toLowerCase();

      // Clean up any legacy alias keys and store ONLY under the single canonical key
      Object.keys(outlets).forEach(k => {
        if (k !== canonicalId && normalizeServerOutletId(k) === canonicalId) {
          delete outlets[k];
        }
      });
      outlets[canonicalId] = existing;

      writeOutletsData(outlets);

      const cleanFeatureName = typeof featureName === 'string' && featureName.trim() ? featureName.trim() : 'Data Outlet';
      const cleanSourceTabId = typeof sourceTabId === 'string' ? sourceTabId : '';

      // Record & broadcast live notification for all connected users
      const currentNotifs = readNotifications();
      const submitNotif = {
        id: `notif_submit_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        user: existing.lastUpdatedBy,
        outlet: canonicalId,
        message: `telah submit ${cleanFeatureName} (real-time update)`,
        timestamp: existing.updatedAt
      };
      const nextNotifs = [submitNotif, ...currentNotifs].slice(0, 30);
      writeNotifications(nextNotifs);

      broadcastSyncEvent('outlet_submitted', {
        outletId: canonicalId,
        updatedAt: existing.updatedAt,
        submittedBy: existing.lastUpdatedBy,
        featureName: cleanFeatureName,
        sourceTabId: cleanSourceTabId,
        version: outletsVersion,
        etag: outletsETag,
        outletData: existing
      });

      broadcastSyncEvent('notification_created', {
        notification: submitNotif,
        notifications: nextNotifs.slice(0, 20),
        etag: notificationsETag
      });

      res.json({ 
        success: true, 
        updatedAt: existing.updatedAt,
        outletId: canonicalId,
        etag: outletsETag
      });
    } catch (error) {
      console.error(`Error saving outlet ${req.params.outletId}:`, error);
      res.status(500).json({ error: "Failed to save outlet data" });
    }
  });

  app.get("/api/sync/system-config", (req, res) => {
    try {
      const config = readSystemConfig();
      const clientETag = req.headers['if-none-match'];
      if (clientETag && clientETag === systemConfigETag) {
        return res.status(304).end();
      }
      res.setHeader('ETag', systemConfigETag);
      res.setHeader('Cache-Control', 'no-cache, must-revalidate');
      res.json({ success: true, config });
    } catch (error) {
      res.status(500).json({ error: "Failed to read system config" });
    }
  });

  app.post("/api/sync/system-config", (req, res) => {
    try {
      const updates = req.body && typeof req.body === 'object' ? req.body : {};
      const current = readSystemConfig();
      const next = { ...current, ...updates, updatedAt: new Date().toISOString() };
      writeSystemConfig(next);
      broadcastSyncEvent('system_config_updated', {
        config: next,
        version: systemConfigVersion,
        etag: systemConfigETag
      });
      res.json({ success: true, config: next });
    } catch (error) {
      res.status(500).json({ error: "Failed to update system config" });
    }
  });

  app.get("/api/sync/notifications", (req, res) => {
    try {
      const list = readNotifications();
      const clientETag = req.headers['if-none-match'];
      if (clientETag && clientETag === notificationsETag) {
        return res.status(304).end();
      }
      res.setHeader('ETag', notificationsETag);
      res.setHeader('Cache-Control', 'no-cache, must-revalidate');
      res.json({ success: true, notifications: list.slice(0, 20) });
    } catch (error) {
      res.status(500).json({ error: "Failed to read notifications" });
    }
  });

  app.post("/api/sync/notifications", (req, res) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const list = readNotifications();
      const entry = {
        id: body.id || `notif_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        user: body.user || 'System',
        outlet: body.outlet || 'SEMUA OUTLET',
        message: body.message || '',
        timestamp: typeof body.timestamp === 'string' && body.timestamp ? body.timestamp : new Date().toISOString()
      };
      if (!entry.message) {
        return res.status(400).json({ error: "Missing notification message" });
      }
      const next = [entry, ...list.filter((n: any) => n.id !== entry.id)].slice(0, 30);
      writeNotifications(next);
      broadcastSyncEvent('notification_created', {
        notification: entry,
        notifications: next.slice(0, 20),
        etag: notificationsETag
      });
      res.json({ success: true, notification: entry });
    } catch (error) {
      res.status(500).json({ error: "Failed to save notification" });
    }
  });

  app.get("/api/sync/chat", (req, res) => {
    try {
      const list = readChatMessages();
      const clientETag = req.headers['if-none-match'];
      if (clientETag && clientETag === chatMessagesETag) {
        return res.status(304).end();
      }
      res.setHeader('ETag', chatMessagesETag);
      res.setHeader('Cache-Control', 'no-cache, must-revalidate');
      res.json({ success: true, messages: list.slice(-50) });
    } catch (error) {
      res.status(500).json({ error: "Failed to read chat messages" });
    }
  });

  app.post("/api/sync/chat", (req, res) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      if (!text) {
        return res.status(400).json({ error: "Message text is required" });
      }
      const list = readChatMessages();
      const entry = {
        id: body.id || `chat_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        text,
        senderEmail: body.senderEmail || '',
        senderName: body.senderName || 'User',
        photoURL: body.photoURL || '',
        timestamp: typeof body.timestamp === 'string' && body.timestamp ? body.timestamp : new Date().toISOString(),
        outlet: body.outlet || 'UNKNOWN'
      };
      const next = [...list.filter((m: any) => m.id !== entry.id), entry].slice(-100);
      writeChatMessages(next);
      broadcastSyncEvent('chat_message', {
        message: entry,
        messages: next.slice(-50),
        etag: chatMessagesETag
      });
      res.json({ success: true, message: entry });
    } catch (error) {
      res.status(500).json({ error: "Failed to save chat message" });
    }
  });

  // Get list of backups
  app.get("/api/backups", (req, res) => {
    try {
      const files = fs.readdirSync(BACKUPS_DIR);
      const backups = files
        .filter(f => f.endsWith(".json"))
        .map(f => {
          const stats = fs.statSync(path.join(BACKUPS_DIR, f));
          return {
            id: f.replace(".json", ""),
            name: `Backup ${f.replace(".json", "").replace(/_/g, " ")}`,
            timestamp: stats.mtime.toISOString()
          };
        })
        .sort((a, b) => b.timestamp.localeCompare(a.timestamp));
      
      res.json({ backups });
    } catch (error) {
      res.status(500).json({ error: "Failed to list backups" });
    }
  });

  // Create a backup
  app.post("/api/backups", (req, res) => {
    try {
      const { data, outletId } = req.body;
      const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
      const filename = `${outletId || "global"}_${timestamp}.json`;
      fs.writeFileSync(path.join(BACKUPS_DIR, filename), JSON.stringify(data, null, 2));
      
      // Keep only last 30 backups
      const files = fs.readdirSync(BACKUPS_DIR)
        .filter(f => f.endsWith(".json"))
        .map(f => ({ name: f, time: fs.statSync(path.join(BACKUPS_DIR, f)).mtime.getTime() }))
        .sort((a, b) => b.time - a.time);
      
      if (files.length > 30) {
        files.slice(30).forEach(f => fs.unlinkSync(path.join(BACKUPS_DIR, f.name)));
      }

      res.json({ success: true, id: filename.replace(".json", "") });
    } catch (error) {
      res.status(500).json({ error: "Failed to create backup" });
    }
  });

  // Restore a backup
  app.post("/api/backups/restore/:backupId", (req, res) => {
    try {
      const { backupId } = req.params;
      const filePath = path.join(BACKUPS_DIR, `${backupId}.json`);
      if (!fs.existsSync(filePath)) {
        return res.status(404).json({ error: "Backup not found" });
      }
      const data = JSON.parse(fs.readFileSync(filePath, "utf-8"));
      res.json({ success: true, data });
    } catch (error) {
      res.status(500).json({ error: "Failed to restore backup" });
    }
  });

  // Determine whether to run in dev mode with Vite or serve production static build
  const distDir = path.join(process.cwd(), 'dist');
  const hasDist = fs.existsSync(path.join(distDir, 'index.html'));
  const isDev = process.env.npm_lifecycle_event === 'dev' || 
                (!hasDist && process.env.NODE_ENV !== 'production');

  if (isDev) {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    // Production: serve built static files directly with caching
    app.use(express.static(distDir, {
      maxAge: '1h'
    }));

    // SPA fallback route for any client-side navigation
    app.get("*all", (_req, res) => {
      const indexPath = path.join(distDir, "index.html");
      if (fs.existsSync(indexPath)) {
        res.sendFile(indexPath);
      } else {
        res.status(404).send("Not Found");
      }
    });
  }

  httpServer.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://0.0.0.0:${PORT} (${isDev ? 'development' : 'production'})`);
  });

  const shutdown = () => {
    httpServer.close(() => {
      process.exit(0);
    });
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  process.on("uncaughtException", (err) => {
    console.error("Uncaught exception in server:", err);
  });
  process.on("unhandledRejection", (reason) => {
    console.error("Unhandled rejection in server:", reason);
  });
}

startServer();
