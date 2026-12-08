import http from "http";
import fs from "fs";
import path from "path";
import { WebSocketServer } from "ws";
import { fileURLToPath } from "url";
import Database from "better-sqlite3";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;
const DB_PATH = process.env.DB_PATH || path.join(__dirname, "life.db");

const TILE_W = 16;
const TILE_H = 16;
const MAX_DRAW_TILES = 4;

// Sparse infinite board: key "x,y" -> true (source of truth, in-memory cache)
const live = new Set();
// cells in blue tile don't evolve until go; each frozen tile is owned by one user
const frozenOwners = new Map(); // tileKey -> ownerId
const cellKey = (x, y) => `${x},${y}`;
const parseCellKey = (k) => k.split(",").map(Number);
let nextClientId = 1;

// SQL database (persistent store)
const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");
db.exec(`
    CREATE TABLE IF NOT EXISTS cells (
        x INTEGER NOT NULL,
        y INTEGER NOT NULL,
        PRIMARY KEY (x, y)
    );
`);
const stmtInsertCell = db.prepare("INSERT OR IGNORE INTO cells (x, y) VALUES (?, ?)");
const stmtDeleteCell = db.prepare("DELETE FROM cells WHERE x = ? AND y = ?");
const stmtLoadAll = db.prepare("SELECT x, y FROM cells");

function loadFromDb() {
    const rows = stmtLoadAll.all();
    live.clear();
    for (const row of rows) {
        live.add(cellKey(Number(row.x), Number(row.y)));
    }
    console.log(`loaded ${live.size} live cells from ${DB_PATH}`);
}
loadFromDb();

function floorDiv(n, d) {
    return Math.floor(n / d);
}

function mod(n, d) {
    return ((n % d) + d) % d;
}

function tileKey(tx, ty) {
    return `${ty},${tx}`; // Y first, per OWOT invariant
}

function parseTileKey(k) {
    const parts = k.split(",").map(Number);
    return { tx: parts[1], ty: parts[0] };
}

function cellToTile(x, y) {
    const tx = floorDiv(x, TILE_W);
    const ty = floorDiv(y, TILE_H);
    const lx = mod(x, TILE_W);
    const ly = mod(y, TILE_H);
    return { tx, ty, lx, ly };
}

function neighbors(x, y) {
    const out = [];
    for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            out.push([x + dx, y + dy]);
        }
    }
    return out;
}

const persistChanges = db.transaction((born, died) => {
    for (const [x, y] of born) stmtInsertCell.run(x, y);
    for (const [x, y] of died) stmtDeleteCell.run(x, y);
});

function step() {
    const counts = new Map();
    for (const k of live) {
        const [x, y] = parseCellKey(k);
        for (const [nx, ny] of neighbors(x, y)) {
            const nk = cellKey(nx, ny);
            counts.set(nk, (counts.get(nk) || 0) + 1);
        }
    }
    const next = new Set();
    for (const [k, n] of counts) {
        if (n === 3 || (n === 2 && live.has(k))) next.add(k);
    }

    // Frozen tiles keep their current cells: suppress births and preserve deaths.
    if (frozenOwners.size) {
        for (const k of next) {
            if (live.has(k)) continue;
            const [x, y] = parseCellKey(k);
            const { tx, ty } = cellToTile(x, y);
            if (frozenOwners.has(tileKey(tx, ty))) next.delete(k);
        }
        for (const k of live) {
            const [x, y] = parseCellKey(k);
            const { tx, ty } = cellToTile(x, y);
            if (frozenOwners.has(tileKey(tx, ty))) next.add(k);
        }
    }

    const changedTiles = new Set();
    const born = [];
    const died = [];
    // Cells that died
    for (const k of live) {
        if (!next.has(k)) {
            const [x, y] = parseCellKey(k);
            const { tx, ty } = cellToTile(x, y);
            changedTiles.add(tileKey(tx, ty));
            died.push([x, y]);
        }
    }
    // Cells that were born
    for (const k of next) {
        if (!live.has(k)) {
            const [x, y] = parseCellKey(k);
            const { tx, ty } = cellToTile(x, y);
            changedTiles.add(tileKey(tx, ty));
            born.push([x, y]);
        }
    }

    live.clear();
    for (const k of next) live.add(k);
    if (born.length || died.length) persistChanges(born, died);
    return changedTiles;
}

function getTileContent(tx, ty) {
    // Read from in-memory cache (kept in sync with DB; mirrors memTileCache being source of truth).
    const cells = [];
    const x0 = tx * TILE_W;
    const y0 = ty * TILE_H;
    for (let ly = 0; ly < TILE_H; ly++) {
        for (let lx = 0; lx < TILE_W; lx++) {
            const x = x0 + lx;
            const y = y0 + ly;
            if (live.has(cellKey(x, y))) cells.push([lx, ly]);
        }
    }
    return { cells };
}

function setCell(x, y, alive) {
    const k = cellKey(x, y);
    const had = live.has(k);
    if (alive) {
        if (had) return null;
        live.add(k);
        stmtInsertCell.run(x, y);
    } else {
        if (!had) return null;
        live.delete(k);
        stmtDeleteCell.run(x, y);
    }
    const { tx, ty } = cellToTile(x, y);
    return tileKey(tx, ty);
}

function normalizeRect(r) {
    const minX = Math.floor(Number(r.min_tileX ?? r.minX ?? r.x ?? 0));
    const minY = Math.floor(Number(r.min_tileY ?? r.minY ?? r.y ?? 0));
    const maxX = Math.floor(Number(r.max_tileX ?? r.maxX ?? (minX + (r.w || 1) - 1)));
    const maxY = Math.floor(Number(r.max_tileY ?? r.maxY ?? (minY + (r.h || 1) - 1)));
    return {
        minX: Math.min(minX, maxX),
        minY: Math.min(minY, maxY),
        maxX: Math.max(minX, maxX),
        maxY: Math.max(minY, maxY)
    };
}

function rectArea(r) {
    return (r.maxX - r.minX + 1) * (r.maxY - r.minY + 1);
}

function partitionRectangle(rect) {
    // Split into sub-rects of at most ~100 tiles, mirroring OWOT's approach.
    const out = [];
    const width = rect.maxX - rect.minX + 1;
    const height = rect.maxY - rect.minY + 1;
    if (width * height <= 100) return [rect];

    if (width >= 100) {
        for (let x = rect.minX; x <= rect.maxX; x += 100) {
            out.push({
                minX: x,
                minY: rect.minY,
                maxX: Math.min(x + 99, rect.maxX),
                maxY: rect.maxY
            });
        }
        return out;
    }

    const blockH = Math.max(1, Math.floor(100 / width));
    for (let y = rect.minY; y <= rect.maxY; y += blockH) {
        out.push({
            minX: rect.minX,
            minY: y,
            maxX: rect.maxX,
            maxY: Math.min(y + blockH - 1, rect.maxY)
        });
    }
    return out;
}

function fetchTiles(fetchRectangles) {
    if (!Array.isArray(fetchRectangles)) {
        return { error: "Invalid fetchRectangles" };
    }
    if (fetchRectangles.length > 50) {
        return { error: "Too many rectangles" };
    }

    const rects = [];
    let total = 0;
    for (const raw of fetchRectangles) {
        const r = normalizeRect(raw);
        const w = r.maxX - r.minX + 1;
        const h = r.maxY - r.minY + 1;
        if (w <= 0 || h <= 0) continue;
        if (w > 50 || h > 50) {
            return { error: "Rectangle too large" };
        }
        total += rectArea(r);
        if (total > 5000) {
            return { error: "Too many tiles" };
        }
        rects.push(r);
    }

    const tiles = {};
    const frozen = [];
    for (const rect of rects) {
        const parts = partitionRectangle(rect);
        for (const part of parts) {
            for (let ty = part.minY; ty <= part.maxY; ty++) {
                for (let tx = part.minX; tx <= part.maxX; tx++) {
                    const k = tileKey(tx, ty);
                    // Prefill null then fill (mirrors OWOT flow; missing stays null).
                    if (!(k in tiles)) tiles[k] = null;
                    tiles[k] = getTileContent(tx, ty);
                    if (frozenOwners.has(k)) frozen.push(k);
                }
            }
        }
    }
    return { tiles, frozen };
}

function clearAll() {
    const changed = new Set();
    for (const k of live) {
        const [x, y] = parseCellKey(k);
        const { tx, ty } = cellToTile(x, y);
        changed.add(tileKey(tx, ty));
    }
    live.clear();
    db.exec("DELETE FROM cells");
    return changed;
}

const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    const p = url.pathname;
    const routes = {
        "/": { file: "index.html", type: "text/html; charset=utf-8" },
        "/index.html": { file: "index.html", type: "text/html; charset=utf-8" },
        "/style.css": { file: "style.css", type: "text/css; charset=utf-8" },
        "/client.js": { file: "client.js", type: "text/javascript; charset=utf-8" }
    };
    const route = routes[p];
    if (route) {
        const data = fs.readFileSync(path.join(__dirname, route.file));
        res.writeHead(200, { "Content-Type": route.type });
        res.end(data);
        return;
    }

    if (p === "/fetch") {
        try {
            let rects = [];
            if (url.searchParams.has("fetchRectangles")) {
                rects = JSON.parse(url.searchParams.get("fetchRectangles"));
            } else if (url.searchParams.has("min_tileX")) {
                rects = [{
                    min_tileX: url.searchParams.get("min_tileX"),
                    min_tileY: url.searchParams.get("min_tileY"),
                    max_tileX: url.searchParams.get("max_tileX"),
                    max_tileY: url.searchParams.get("max_tileY")
                }];
            }
            const result = fetchTiles(rects);
            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify(result));
        } catch (e) {
            res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ error: "Bad request" }));
        }
        return;
    }

    res.writeHead(404);
    res.end("not found");
});

const wss = new WebSocketServer({ server });

function send(ws, msg) {
    if (ws.readyState === 1) ws.send(JSON.stringify(msg));
}

function broadcast(msg) {
    const data = JSON.stringify(msg);
    for (const client of wss.clients) {
        if (client.readyState === 1) client.send(data);
    }
}

function resetDrawCounts() {
    for (const client of wss.clients) {
        if (client.drawnTiles) client.drawnTiles.clear();
    }
}

function releaseTilesForOwner(ownerId) {
    const released = [];
    for (const [k, owner] of frozenOwners.entries()) {
        if (owner === ownerId) {
            frozenOwners.delete(k);
            released.push(k);
        }
    }
    return released;
}

// Only send changed tiles to clients whose viewport actually contains them.
function broadcastTileUpdate(tileKeys) {
    const keys = [...tileKeys];
    for (const client of wss.clients) {
        if (client.readyState !== 1) continue;
        const vp = client.viewport;
        let selected = keys;
        if (vp) {
            selected = [];
            for (const k of keys) {
                const { tx, ty } = parseTileKey(k);
                if (tx >= vp.minX && tx <= vp.maxX && ty >= vp.minY && ty <= vp.maxY) {
                    selected.push(k);
                }
            }
            if (selected.length === 0) continue;
        }
        client.send(JSON.stringify(buildTileUpdate(selected)));
    }
}

function buildTileUpdate(tileKeys) {
    const tiles = {};
    for (const k of tileKeys) {
        const { tx, ty } = parseTileKey(k);
        tiles[k] = getTileContent(tx, ty);
    }
    return { kind: "tileUpdate", tiles };
}

wss.on("connection", (ws) => {
    // Client will issue a fetch for its viewport; no full snapshot dump.
    ws.id = nextClientId++;
    ws.drawnTiles = new Set();
    if (frozenOwners.size) {
        send(ws, { kind: "freeze", tiles: [...frozenOwners.keys()] });
    }

    ws.on("message", (raw) => {
        let msg;
        try {
            msg = JSON.parse(raw);
        } catch {
            return;
        }

        if (msg.kind === "fetch") {
            const result = fetchTiles(msg.fetchRectangles || []);
            if (result.error) {
                send(ws, { kind: "fetch", request: msg.request, error: result.error });
                return;
            }
            send(ws, {
                kind: "fetch",
                request: msg.request,
                tiles: result.tiles,
                frozen: result.frozen
            });
            return;
        }

        if (msg.kind === "viewport") {
            const minX = Math.floor(Number(msg.minX));
            const minY = Math.floor(Number(msg.minY));
            const maxX = Math.floor(Number(msg.maxX));
            const maxY = Math.floor(Number(msg.maxY));
            if ([minX, minY, maxX, maxY].every(Number.isFinite)) {
                ws.viewport = {
                    minX: Math.min(minX, maxX),
                    minY: Math.min(minY, maxY),
                    maxX: Math.max(minX, maxX),
                    maxY: Math.max(minY, maxY)
                };
            }
            return;
        }

        if (msg.kind === "draw" && Array.isArray(msg.cells)) {
            const changed = new Set();
            const newlyFrozen = [];
            for (const c of msg.cells) {
                if (!Array.isArray(c) || c.length < 2) continue;
                const x = Math.floor(Number(c[0]));
                const y = Math.floor(Number(c[1]));
                if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
                if (Math.abs(x) > 1000000 || Math.abs(y) > 1000000) continue;
                const { tx, ty } = cellToTile(x, y);
                const fk = tileKey(tx, ty);
                const owner = frozenOwners.get(fk);
                if (owner !== undefined && owner !== ws.id) continue;
                if (!ws.drawnTiles.has(fk)) {
                    if (ws.drawnTiles.size >= MAX_DRAW_TILES) continue;
                    ws.drawnTiles.add(fk);
                    frozenOwners.set(fk, ws.id);
                    newlyFrozen.push(fk);
                }
                const alive = c[2] !== 0; // default alive
                const tk = setCell(x, y, alive);
                if (tk) changed.add(tk);
            }
            if (newlyFrozen.length) broadcast({ kind: "freeze", tiles: newlyFrozen });
            if (changed.size) {
                broadcastTileUpdate(changed);
            }
            return;
        }

        if (msg.kind === "go") {
            ws.drawnTiles.clear();
            const released = releaseTilesForOwner(ws.id);
            if (released.length) {
                broadcast({ kind: "unfreeze", tiles: released });
            }
            return;
        }

        if (msg.kind === "clear") {
            const changed = clearAll();
            if (changed.size) {
                broadcastTileUpdate(changed);
            } else {
                broadcast({ kind: "tileUpdate", tiles: {} });
            }
            resetDrawCounts();
            if (frozenOwners.size) {
                const tiles = [...frozenOwners.keys()];
                frozenOwners.clear();
                broadcast({ kind: "unfreeze", tiles });
            }
        }
    });

    ws.on("close", () => {
        const released = releaseTilesForOwner(ws.id);
        if (released.length) {
            broadcast({ kind: "unfreeze", tiles: released });
        }
    });
});

const TICK_MS = 150;
setInterval(() => {
    const changed = step();
    if (changed.size) {
        broadcastTileUpdate(changed);
    }
}, TICK_MS);

server.listen(PORT, () => {
    console.log(`ourgameoflife running on http://localhost:${PORT}`);
});
