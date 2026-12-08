const canvas = document.getElementById('c');
const ctx = canvas.getContext('2d');
const statusEl = document.getElementById('status');
const goBtn = document.getElementById('go');
const menuEl = document.getElementById('menu');
const menuPanel = document.getElementById('menuPanel');
const toggleGridCheckbox = document.getElementById('toggleGrid');
//const toggleBtn = document.getElementById('toggle');
//const clearBtn = document.getElementById('clear');

const TILE_W = 16;
const TILE_H = 16;
const FETCH_MARGIN_TILES = 2;
const CHECK_TILE_FETCH_INTERVAL = 1000;
const MAX_DRAW_TILES = 4;

let w = 0;
let h = 0;
let dpr = window.devicePixelRatio || 1;

function resize() {
    dpr = window.devicePixelRatio || 1;
    w = window.innerWidth;
    h = window.innerHeight;
    canvas.width = Math.floor(w * dpr);
    canvas.height = Math.floor(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    draw();
    scheduleFetch();
}
window.addEventListener('resize', resize);

// Tile storage: key "ty,tx" (Y first) -> { cells: Set("lx,ly") } | null (null = fetch in flight)
const tiles = new Map();
const frozenTiles = new Set(); // tile keys that are frozen (blue) until "Go"
const drawnTiles = new Set(); // tiles this user has drawn in since last "Go"
const tileKey = (tx, ty) => `${ty},${tx}`;
const localCellKey = (lx, ly) => `${lx},${ly}`;

function blankTile() {
    return { cells: new Set() };
}

function setTile(tx, ty, data) {
    tiles.set(tileKey(tx, ty), data);
}

function getTile(tx, ty) {
    return tiles.get(tileKey(tx, ty));
}

function hasTile(tx, ty) {
    return tiles.has(tileKey(tx, ty));
}

function deleteTile(tx, ty) {
    tiles.delete(tileKey(tx, ty));
}

function normalizeTileContent(content) {
    const t = blankTile();
    const list = (content && content.cells) || [];
    for (const c of list) {
        const lx = Number(c[0]);
        const ly = Number(c[1]);
        if (lx >= 0 && lx < TILE_W && ly >= 0 && ly < TILE_H) {
            t.cells.add(localCellKey(lx, ly));
        }
    }
    return t;
}

function applyTileData(tileMap) {
    if (!tileMap) return;
    for (const k of Object.keys(tileMap)) {
        const parts = k.split(',');
        const ty = Number(parts[0]);
        const tx = Number(parts[1]);
        const existing = tiles.get(k);
        // Only fill tiles that are pending (null) or unknown. Avoid overwriting newer live updates.
        if (existing !== null && existing !== undefined) continue;
        const content = tileMap[k];
        if (content === null) {
            // Missing tile stays null only as an explicit "unknown" marker; treat as empty.
            setTile(tx, ty, blankTile());
        } else {
            setTile(tx, ty, normalizeTileContent(content));
        }
    }
}

// View
let cellSize = 12; // pixels per cell
let camX = 0; // world cell coord at center
let camY = 0;
let gridVisible = toggleGridCheckbox.checked;

// Interaction
let drawing = false;
let panning = false;
let spaceDown = false;
let lastPan = null;
let drawValue = 1; // 1 alive, 0 erase
let pausedLocal = false; // local display pause only

function worldToScreen(x, y) {
    return [
        (x - camX) * cellSize + w / 2,
        (y - camY) * cellSize + h / 2
    ];
}

function screenToWorld(px, py) {
    return [
        Math.floor((px - w / 2) / cellSize + camX),
        Math.floor((py - h / 2) / cellSize + camY)
    ];
}

function floorDiv(n, d) {
    return Math.floor(n / d);
}

function mod(n, d) {
    return ((n % d) + d) % d;
}

function getVisibleTileRange(marginTiles) {
    const [x0, y0] = screenToWorld(0, 0);
    const [x1, y1] = screenToWorld(w, h);
    const minX = floorDiv(x0, TILE_W) - marginTiles;
    const maxX = floorDiv(x1, TILE_W) + marginTiles;
    const minY = floorDiv(y0, TILE_H) - marginTiles;
    const maxY = floorDiv(y1, TILE_H) + marginTiles;
    return { minX, maxX, minY, maxY };
}

function getLoadedTileRects() {
    const { minX, maxX, minY, maxY } = getVisibleTileRange(1);
    const rects = [];
    for (let ty = minY; ty <= maxY; ty++) {
        for (let tx = minX; tx <= maxX; tx++) {
            const tile = getTile(tx, ty);
            if (!tile || !tile.cells) continue;
            const [sx, sy] = worldToScreen(tx * TILE_W, ty * TILE_H);
            const [ex, ey] = worldToScreen((tx + 1) * TILE_W, (ty + 1) * TILE_H);
            rects.push({
                x: Math.floor(sx),
                y: Math.floor(sy),
                w: Math.ceil(ex) - Math.floor(sx),
                h: Math.ceil(ey) - Math.floor(sy),
                tx,
                ty
            });
        }
    }
    return rects;
}

function drawLoadedBackground(rects) {
    for (const r of rects) {
        ctx.fillStyle = frozenTiles.has(tileKey(r.tx, r.ty)) ? '#0000ff' : '#ffffff';
        ctx.fillRect(r.x, r.y, r.w, r.h);
    }
}

function drawGrid(rects) {
    if (!gridVisible) return;
    if (cellSize < 6) return;

    // Only draw grid inside loaded chunks; unloaded areas stay transparent.
    ctx.save();
    ctx.beginPath();
    for (const r of rects) ctx.rect(r.x, r.y, r.w, r.h);
    if (rects.length === 0) {
        ctx.restore();
        return;
    }
    ctx.clip();

    const [x0, y0] = screenToWorld(0, 0);
    const [x1, y1] = screenToWorld(w, h);
    ctx.strokeStyle = 'rgb(0, 0, 0)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = x0; x <= x1; x++) {
        const sx = Math.floor((x - camX) * cellSize + w / 2) + 0.5;
        ctx.moveTo(sx, 0);
        ctx.lineTo(sx, h);
    }
    for (let y = y0; y <= y1; y++) {
        const sy = Math.floor((y - camY) * cellSize + h / 2) + 0.5;
        ctx.moveTo(0, sy);
        ctx.lineTo(w, sy);
    }
    ctx.stroke();
    ctx.restore();
}

function draw() {
    ctx.clearRect(0, 0, w, h);

    const loadedRects = getLoadedTileRects();
    drawLoadedBackground(loadedRects);
    drawGrid(loadedRects);

    const [x0, y0] = screenToWorld(-cellSize, -cellSize);
    const [x1, y1] = screenToWorld(w + cellSize, h + cellSize);
    const minTX = floorDiv(x0, TILE_W);
    const maxTX = floorDiv(x1, TILE_W);
    const minTY = floorDiv(y0, TILE_H);
    const maxTY = floorDiv(y1, TILE_H);

    ctx.fillStyle = '#000000';
    for (let ty = minTY; ty <= maxTY; ty++) {
        for (let tx = minTX; tx <= maxTX; tx++) {
            const tile = getTile(tx, ty);
            if (!tile || !tile.cells) continue; // null = fetch in flight, missing = not loaded
            if (tile.cells.size === 0) continue;
            ctx.fillStyle = frozenTiles.has(tileKey(tx, ty)) ? '#000000' : '#000000'; // decisions decisions
            const baseX = tx * TILE_W;
            const baseY = ty * TILE_H;
            for (const k of tile.cells) {
                const comma = k.indexOf(',');
                const lx = +k.slice(0, comma);
                const ly = +k.slice(comma + 1);
                const x = baseX + lx;
                const y = baseY + ly;
                if (x < x0 || x > x1 || y < y0 || y > y1) continue;
                const [sx, sy] = worldToScreen(x, y);
                if (gridVisible) {
                    ctx.fillRect(Math.floor(sx) + 1, Math.floor(sy) + 1, Math.ceil(cellSize) - 1, Math.ceil(cellSize) - 1);
                } else {
                    const ex = sx + cellSize;
                    const ey = sy + cellSize;
                    ctx.fillRect(Math.floor(sx), Math.floor(sy), Math.ceil(ex) - Math.floor(sx), Math.ceil(ey) - Math.floor(sy));
                }
            }
        }
    }

    // BROKEN!! only work when zoomed out for some reason idk
    const [ox, oy] = worldToScreen(0, 0);
    ctx.strokeStyle = 'rgba(255,100,100,0.5)';
    ctx.strokeRect(Math.floor(ox) + 0.5, Math.floor(oy) + 0.5, cellSize, cellSize);
}

// owot 
function cullRanges(minX, minY, maxX, maxY, isMissing) {
    const rects = [];
    const h = maxY - minY + 1;
    const w = maxX - minX + 1;
    if (w <= 0 || h <= 0) return rects;
    const used = Array.from({ length: h }, () => Array(w).fill(false));

    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            if (used[y][x] || !isMissing(y + minY, x + minX)) continue;
            let x2 = x;
            while (x2 + 1 < w && !used[y][x2 + 1] && isMissing(y + minY, x2 + 1 + minX)) x2++;
            let y2 = y;
            let canGrow = true;
            while (canGrow && y2 + 1 < h) {
                for (let xx = x; xx <= x2; xx++) {
                    if (used[y2 + 1][xx] || !isMissing(y2 + 1 + minY, xx + minX)) {
                        canGrow = false;
                        break;
                    }
                }
                if (canGrow) y2++;
            }
            for (let yy = y; yy <= y2; yy++) {
                for (let xx = x; xx <= x2; xx++) used[yy][xx] = true;
            }
            rects.push({
                min_tileX: x + minX,
                min_tileY: y + minY,
                max_tileX: x2 + minX,
                max_tileY: y2 + minY
            });
        }
    }
    return rects;
}

function splitRect(rect, maxW, maxH) {
    const out = [];
    for (let y = rect.min_tileY; y <= rect.max_tileY; y += maxH) {
        for (let x = rect.min_tileX; x <= rect.max_tileX; x += maxW) {
            out.push({
                min_tileX: x,
                min_tileY: y,
                max_tileX: Math.min(x + maxW - 1, rect.max_tileX),
                max_tileY: Math.min(y + maxH - 1, rect.max_tileY)
            });
        }
    }
    return out;
}

function enforceFetchLimits(rects) {
    const limited = [];
    let total = 0;
    for (const r of rects) {
        for (const sr of splitRect(r, 50, 50)) {
            const area = (sr.max_tileX - sr.min_tileX + 1) * (sr.max_tileY - sr.min_tileY + 1);
            if (total + area > 5000) continue;
            limited.push(sr);
            total += area;
            if (limited.length >= 50) return limited;
        }
    }
    return limited;
}

// Stolen networking bs
const wsProto = location.protocol === 'https:' ? 'wss' : 'ws';
let ws = null;
let wsReady = false;
let fetchRequestId = 0;
let pendingFetchTimer = null;
let initialFetchDone = false;
let hasConnectedBefore = false;
let lastViewportKey = null;

function send(msg) {
    if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));
}

// Tell the server which tiles we care about so it only sends relevant updates.
function sendViewport() {
    if (!wsReady) return;
    const keep = getVisibleTileRange(FETCH_MARGIN_TILES + 8);
    const key = `${keep.minX},${keep.minY},${keep.maxX},${keep.maxY}`;
    if (key === lastViewportKey) return;
    lastViewportKey = key;
    send({
        kind: 'viewport',
        minX: keep.minX,
        maxX: keep.maxX,
        minY: keep.minY,
        maxY: keep.maxY
    });
}

function fetchTilesHTTP(rects) {
    const params = new URLSearchParams();
    params.set('fetchRectangles', JSON.stringify(rects));
    return fetch('/fetch?' + params.toString())
        .then((r) => r.json());
}

function addFrozenTiles(list) {
    if (!Array.isArray(list)) return;
    for (const k of list) frozenTiles.add(k);
}

function removeFrozenTiles(list) {
    if (!Array.isArray(list)) return;
    for (const k of list) frozenTiles.delete(k);
}

function getAndFetchTiles() {
    sendViewport();

    const range = getVisibleTileRange(FETCH_MARGIN_TILES);
    const { minX, maxX, minY, maxY } = range;

    const isMissing = (ty, tx) => {
        const t = getTile(tx, ty);
        // null means "fetch in flight" (reserved) -> don't re-request
        return t === undefined;
    };

    const rects = enforceFetchLimits(cullRanges(minX, minY, maxX, maxY, isMissing));
    if (rects.length === 0) return;

    const reserve = () => {
        for (const r of rects) {
            for (let ty = r.min_tileY; ty <= r.max_tileY; ty++) {
                for (let tx = r.min_tileX; tx <= r.max_tileX; tx++) {
                    if (!hasTile(tx, ty)) setTile(tx, ty, null);
                }
            }
        }
    };

    const doWsFetch = () => {
        reserve();
        send({
            kind: 'fetch',
            fetchRectangles: rects,
            request: ++fetchRequestId
        });
    };

    if (!initialFetchDone) {
        reserve();
        initialFetchDone = true;
        fetchTilesHTTP(rects).then((data) => {
            if (data && data.tiles) {
                applyTileData(data.tiles);
                addFrozenTiles(data.frozen);
                draw();
            } else {
                send({ kind: 'fetch', fetchRectangles: rects, request: -1 });
            }
        }).catch(() => {
            send({ kind: 'fetch', fetchRectangles: rects, request: -1 });
        });
        return;
    }

    if (wsReady) {
        doWsFetch();
    }
}

function scheduleFetch() {
    if (pendingFetchTimer) return;
    pendingFetchTimer = setTimeout(() => {
        pendingFetchTimer = null;
        getAndFetchTiles();
    }, 150);
}

function clearOffscreenTiles() {
    const keep = getVisibleTileRange(FETCH_MARGIN_TILES + 8);
    for (const k of tiles.keys()) {
        const parts = k.split(',');
        const ty = Number(parts[0]);
        const tx = Number(parts[1]);
        if (tx < keep.minX || tx > keep.maxX || ty < keep.minY || ty > keep.maxY) {
            tiles.delete(k);
            frozenTiles.delete(k);
        }
    }
}

function connect() {
    ws = new WebSocket(wsProto + '://' + location.host);
    ws.addEventListener('open', () => {
        wsReady = true;
        statusEl.textContent = 'Online';
        statusEl.style.color = '#00ff00';
        if (hasConnectedBefore) {
            for (const [k, v] of tiles.entries()) {
                if (v === null) tiles.delete(k);
            }
        }
        hasConnectedBefore = true;
        lastViewportKey = null;
        drawnTiles.clear();
        getAndFetchTiles();
    });
    ws.addEventListener('close', () => {
        wsReady = false;
        statusEl.textContent = 'Offline';
        statusEl.style.color = '#ff0000';
    });
    ws.addEventListener('message', (ev) => {
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }

        if (msg.kind === 'fetch') {
            if (msg.error) {
                // Release reserved tiles on error so they can be retried.
                for (const [k, v] of tiles.entries()) {
                    if (v === null) tiles.delete(k);
                }
                return;
            }
            if (msg.tiles) {
                applyTileData(msg.tiles);
                addFrozenTiles(msg.frozen);
                if (!pausedLocal) draw();
                clearOffscreenTiles();
            }
            return;
        }

        if (msg.kind === 'freeze') {
            addFrozenTiles(msg.tiles);
            if (!pausedLocal) draw();
            return;
        }

        if (msg.kind === 'unfreeze') {
            removeFrozenTiles(msg.tiles);
            if (Array.isArray(msg.tiles)) {
                for (const k of msg.tiles) drawnTiles.delete(k);
            } else {
                drawnTiles.clear();
            }
            if (!pausedLocal) draw();
            return;
        }

        if (msg.kind === 'tileUpdate') {
            if (msg.tiles) {
                // Only apply updates for tiles we already know about / care about.
                for (const k of Object.keys(msg.tiles)) {
                    if (!tiles.has(k)) continue;
                    const content = msg.tiles[k];
                    tiles.set(k, normalizeTileContent(content));
                }
                if (!pausedLocal) draw();
            }
        }
    });
}

function sendDraw(x, y, value) {
    if (!wsReady) return;

    const tx = floorDiv(x, TILE_W);
    const ty = floorDiv(y, TILE_H);
    const fk = tileKey(tx, ty);
    // Don't draw into a tile frozen by someone else.
    if (frozenTiles.has(fk) && !drawnTiles.has(fk)) return;
    if (!drawnTiles.has(fk)) {
        if (drawnTiles.size >= MAX_DRAW_TILES) return;
        drawnTiles.add(fk);
    }

    send({ kind: 'draw', cells: [[x, y, value]] });
    // Optimistic local update into the tile.
    const lx = mod(x, TILE_W);
    const ly = mod(y, TILE_H);
    let tile = getTile(tx, ty);
    if (!tile) {
        tile = blankTile();
        setTile(tx, ty, tile);
    }
    const lk = localCellKey(lx, ly);
    if (value) tile.cells.add(lk); else tile.cells.delete(lk);
    frozenTiles.add(fk);
    draw();
}

function paintAtEvent(e) {
    const rect = canvas.getBoundingClientRect();
    const [x, y] = screenToWorld(e.clientX - rect.left, e.clientY - rect.top);
    sendDraw(x, y, drawValue);
}

canvas.addEventListener('contextmenu', (e) => e.preventDefault());
canvas.addEventListener('mousedown', (e) => {
    if (e.button === 2 || spaceDown) {
        panning = true;
        lastPan = { x: e.clientX, y: e.clientY, camX, camY };
        return;
    }
    drawing = true;
    drawValue = e.shiftKey ? 0 : 1;
    paintAtEvent(e);
});
window.addEventListener('mousemove', (e) => {
    if (panning && lastPan) {
        const dx = e.clientX - lastPan.x;
        const dy = e.clientY - lastPan.y;
        camX = lastPan.camX - dx / cellSize;
        camY = lastPan.camY - dy / cellSize;
        draw();
        scheduleFetch();
        return;
    }
    if (drawing) paintAtEvent(e);
});
window.addEventListener('mouseup', () => { drawing = false; panning = false; lastPan = null; });

canvas.addEventListener('wheel', (e) => {
    e.preventDefault();

    if (e.ctrlKey) {
        // Ctrl + scroll: zoom in/out toward the mouse.
        const rect = canvas.getBoundingClientRect();
        const mouseX = e.clientX - rect.left;
        const mouseY = e.clientY - rect.top;
        const [wx, wy] = screenToWorld(mouseX, mouseY);
        const factor = Math.pow(1.1, -Math.sign(e.deltaY));
        const newSize = Math.min(60, Math.max(2, cellSize * factor));
        camX = wx - (mouseX - w / 2) / newSize;
        camY = wy - (mouseY - h / 2) / newSize;
        cellSize = newSize;
    } else if (e.shiftKey) {
        // Shift + scroll: pan side to side.
        const delta = e.deltaX !== 0 ? e.deltaX : e.deltaY;
        camX += delta / cellSize;
    } else {
        // Scroll: pan up and down.
        camY += e.deltaY / cellSize;
    }

    draw();
    scheduleFetch();
}, { passive: false });

window.addEventListener('keydown', (e) => {
    if (e.code === 'Space') { spaceDown = true; e.preventDefault(); }
});
window.addEventListener('keyup', (e) => {
    if (e.code === 'Space') spaceDown = false;
});

goBtn.addEventListener('click', () => {
    // Only release this user's own drawing spaces; server will unfreeze just our tiles.
    for (const k of drawnTiles) frozenTiles.delete(k);
    drawnTiles.clear();
    draw();
    send({ kind: 'go' });
});

menuEl.addEventListener('click', () => {
    menuPanel.style.display = menuPanel.style.display === 'none' ? '' : 'none';
});

menuPanel.addEventListener('click', (e) => {
    e.stopPropagation();
});

toggleGridCheckbox.addEventListener('change', () => {
    gridVisible = toggleGridCheckbox.checked;
    draw();
});

document.addEventListener('click', (e) => {
    if (!menuEl.contains(e.target)) menuPanel.style.display = 'none';
});

/*toggleBtn.addEventListener('click', () => {
    pausedLocal = !pausedLocal;
    toggleBtn.textContent = pausedLocal ? 'Resume' : 'Pause';
    if (!pausedLocal) {
        statusEl.textContent = wsReady ? 'connected' : 'disconnected';
        draw();
        scheduleFetch();
    }
});

clearBtn.addEventListener('click', () => {
    send({ kind: 'clear' });
});*/

setInterval(() => {
    if (wsReady) getAndFetchTiles();
}, CHECK_TILE_FETCH_INTERVAL);

resize();
connect();
getAndFetchTiles();
