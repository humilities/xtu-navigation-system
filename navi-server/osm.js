// 湘潭大学羊牯塘校区范围。导入只取这个框里的建筑和步行路。
const CAMPUS_BBOX = { south: 27.876, west: 112.845, north: 27.896, east: 112.872 };

const OVERPASS_ENDPOINTS = [
    'https://overpass-api.de/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter'
];

const WALKABLE = new Set([
    'footway', 'pedestrian', 'path', 'steps', 'living_street',
    'residential', 'service', 'unclassified', 'tertiary', 'cycleway', 'track'
]);

const SCHEMA_STATEMENTS = [
    `ALTER TABLE locations ADD COLUMN IF NOT EXISTS osm_id TEXT`,
    `ALTER TABLE locations ADD COLUMN IF NOT EXISTS kind TEXT DEFAULT 'place'`,
    `ALTER TABLE locations ADD COLUMN IF NOT EXISTS footprint geometry(Geometry, 4326)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS locations_osm_id_key ON locations (osm_id)`,
    `ALTER TABLE edges ADD COLUMN IF NOT EXISTS origin TEXT DEFAULT 'manual'`,
    `UPDATE locations SET kind = 'place' WHERE kind IS NULL`,
    `UPDATE edges SET origin = 'manual' WHERE origin IS NULL`,
    `CREATE OR REPLACE VIEW view_bidirectional_paths AS
        SELECT source_node, target_node, distance, flow_morning, flow_noon, flow_evening,
               (distance * flow_morning) AS cost_morning,
               (distance * flow_noon) AS cost_noon,
               (distance * flow_evening) AS cost_evening
        FROM edges
        UNION ALL
        SELECT target_node AS source_node, source_node AS target_node, distance,
               flow_morning, flow_noon, flow_evening,
               (distance * flow_morning) AS cost_morning,
               (distance * flow_noon) AS cost_noon,
               (distance * flow_evening) AS cost_evening
        FROM edges`
];

function bboxClause(bbox = CAMPUS_BBOX) {
    return `${bbox.south},${bbox.west},${bbox.north},${bbox.east}`;
}

function buildingQuery(bbox = CAMPUS_BBOX) {
    const box = bboxClause(bbox);
    return `[out:json][timeout:90];
(
  way["building"](${box});
  relation["building"](${box});
);
out geom;
`;
}

function highwayQuery(bbox = CAMPUS_BBOX) {
    return `[out:json][timeout:90];
way["highway"](${bboxClause(bbox)});
out geom;
`;
}

function usableOverpassPayload(data) {
    if (!data || !Array.isArray(data.elements) || data.elements.length === 0) return false;
    const stamp = data.osm3s && String(data.osm3s.timestamp_osm_base || '');
    if (stamp && !/^\d{4}-\d{2}-\d{2}/.test(stamp)) return false;
    return true;
}

function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function requestOverpass(endpoint, query) {
    const url = `${endpoint}?${new URLSearchParams({ data: query })}`;
    const response = await fetch(url, {
        method: 'GET',
        headers: {
            'User-Agent': 'xtu-navigation-system/1.0 (campus map import)',
            'Accept': 'application/json'
        },
        signal: AbortSignal.timeout(120000)
    });
    const text = await response.text();
    const host = new URL(endpoint).host;
    if (!response.ok || text.trim().startsWith('<') || text.trim().startsWith('#')) {
        throw new Error(`${host} 返回 ${response.status}`);
    }
    let data;
    try {
        data = JSON.parse(text);
    } catch (_) {
        throw new Error(`${host} 返回的不是地图数据`);
    }
    if (!usableOverpassPayload(data)) {
        throw new Error(`${host} 没有返回校园数据`);
    }
    return data;
}

async function fetchQuery(query, label) {
    const errors = [];
    for (let attempt = 1; attempt <= 3; attempt++) {
        for (const endpoint of OVERPASS_ENDPOINTS) {
            const host = new URL(endpoint).host;
            try {
                console.log(`正在读取${label}（${host}，第 ${attempt} 次）`);
                return await requestOverpass(endpoint, query);
            } catch (err) {
                errors.push(err.message);
                console.warn(`未成功：${err.message}`);
            }
        }
        if (attempt < 3) await delay(4000 * attempt);
    }
    throw new Error(`OpenStreetMap 暂时不可用：${errors[errors.length - 1]}`);
}

function decodeXml(value) {
    return String(value)
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&');
}

function parseOsmMap(xml) {
    const nodes = new Map();
    const nodeRe = /<node\b([^>]*?)\/?>/g;
    let match;
    while ((match = nodeRe.exec(xml))) {
        const attrs = match[1];
        const id = /id="(\d+)"/.exec(attrs);
        const lat = /lat="([^"]+)"/.exec(attrs);
        const lon = /lon="([^"]+)"/.exec(attrs);
        if (!id || !lat || !lon) continue;
        nodes.set(id[1], { lat: Number(lat[1]), lon: Number(lon[1]) });
    }

    const elements = [];
    const wayRe = /<way\b([^>]*)>([\s\S]*?)<\/way>/g;
    while ((match = wayRe.exec(xml))) {
        const id = /id="(\d+)"/.exec(match[1]);
        if (!id) continue;
        const body = match[2];
        const tags = {};
        const tagRe = /<tag k="([^"]*)" v="([^"]*)"\s*\/>/g;
        let tag;
        while ((tag = tagRe.exec(body))) tags[decodeXml(tag[1])] = decodeXml(tag[2]);
        const geometry = [];
        const ndRe = /<nd ref="(\d+)"\s*\/>/g;
        let nd;
        while ((nd = ndRe.exec(body))) {
            const point = nodes.get(nd[1]);
            if (point) geometry.push(point);
        }
        if (geometry.length >= 2) {
            elements.push({ type: 'way', id: Number(id[1]), tags, geometry });
        }
    }
    return { elements };
}

async function fetchOsmMap(bbox = CAMPUS_BBOX) {
    const url = `https://api.openstreetmap.org/api/0.6/map?bbox=${bbox.west},${bbox.south},${bbox.east},${bbox.north}`;
    console.log('正在下载校园地图…');
    const response = await fetch(url, {
        headers: {
            'User-Agent': 'xtu-navigation-system/1.0 (campus map import)',
            'Accept': 'application/xml'
        },
        signal: AbortSignal.timeout(120000)
    });
    const text = await response.text();
    if (!response.ok || !text.includes('<osm')) {
        throw new Error(`地图接口返回 ${response.status}`);
    }
    const data = parseOsmMap(text);
    if (data.elements.length === 0) throw new Error('校园地图里没有建筑或道路');
    return data;
}

async function fetchOverpass(bbox = CAMPUS_BBOX) {
    try {
        return await fetchOsmMap(bbox);
    } catch (err) {
        console.warn(`地图接口未成功：${err.message}，改用查询服务重试`);
    }
    const buildings = await fetchQuery(buildingQuery(bbox), '建筑');
    const highways = await fetchQuery(highwayQuery(bbox), '步行路');
    return { elements: [...buildings.elements, ...highways.elements] };
}

function normalizeName(value) {
    return String(value || '')
        .replace(/湘潭大学|湘大/g, '')
        .replace(/\s+/g, '')
        .trim()
        .toLowerCase();
}

function namesMatch(left, right) {
    const a = normalizeName(left);
    const b = normalizeName(right);
    if (!a || !b) return false;
    return a === b || a.includes(b) || b.includes(a);
}

function placeName(tags) {
    const name = tags['name:zh'] || tags.name || '';
    const trimmed = String(name).trim();
    return trimmed || null;
}

function classifyBuilding(tags) {
    const name = (placeName(tags) || '').replace(/湘潭大学|湘潭/g, '');
    const building = tags.building || '';
    const amenity = tags.amenity || '';
    if (/食堂|餐厅/.test(name) || amenity === 'canteen' || building === 'canteen') return 'canteen';
    if (/宿舍|公寓/.test(name) || building === 'dormitory') return 'dormitory';
    if (/球场|体育馆|体育/.test(name) || building === 'sports_hall' || tags.leisure === 'pitch') return 'sports';
    if (/门|广场|潭|湖|亭|雕塑|铜像/.test(name)) return 'landmark';
    if (/馆|楼|学院|教学|实验|图书馆|中心/.test(name) || ['university', 'college', 'school', 'hospital', 'office'].includes(building)) {
        return 'teaching';
    }
    return '校园建筑';
}

function heightFromTags(tags, category) {
    const rawHeight = parseFloat(String(tags.height || '').replace(/[^\d.]/g, ''));
    if (Number.isFinite(rawHeight) && rawHeight > 0) {
        return { meters: rawHeight, explicit: true };
    }
    const levels = parseFloat(tags['building:levels']);
    if (Number.isFinite(levels) && levels > 0) {
        return { meters: Math.round(levels * 3.2 * 10) / 10, explicit: true };
    }
    const name = placeName(tags) || '';
    if (category === 'landmark' && /潭|湖|广场|门|亭/.test(name)) return { meters: 0, explicit: false };
    if (category === 'canteen') return { meters: 8, explicit: false };
    if (category === 'dormitory') return { meters: 24, explicit: false };
    if (category === 'sports') return { meters: 12, explicit: false };
    if (category === 'teaching') return { meters: 18, explicit: false };
    return { meters: 12, explicit: false };
}

function closeRing(points) {
    if (!Array.isArray(points) || points.length < 4) return null;
    const ring = points.map(point => [Number(point.lon), Number(point.lat)]);
    if (ring.some(coord => !Number.isFinite(coord[0]) || !Number.isFinite(coord[1]))) return null;
    const first = ring[0];
    const last = ring[ring.length - 1];
    if (first[0] !== last[0] || first[1] !== last[1]) ring.push([first[0], first[1]]);
    if (ring.length < 4) return null;
    return ring;
}

function pointInRing(lng, lat, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const xi = ring[i][0];
        const yi = ring[i][1];
        const xj = ring[j][0];
        const yj = ring[j][1];
        const intersect = ((yi > lat) !== (yj > lat))
            && (lng < (xj - xi) * (lat - yi) / ((yj - yi) || 1e-12) + xi);
        if (intersect) inside = !inside;
    }
    return inside;
}

function isWalkable(tags) {
    if (!tags || !WALKABLE.has(tags.highway)) return false;
    if (tags.access === 'private' || tags.foot === 'no') return false;
    if (tags.highway === 'construction' || tags.construction) return false;
    return true;
}

function parseOverpass(data) {
    const buildings = [];
    const highways = [];
    for (const element of data.elements || []) {
        if (element.type === 'way' && element.tags && element.tags.building && element.geometry) {
            const ring = closeRing(element.geometry);
            if (!ring) continue;
            const category = classifyBuilding(element.tags);
            const height = heightFromTags(element.tags, category);
            buildings.push({
                osmId: `w${element.id}`,
                name: placeName(element.tags),
                category,
                height: height.meters,
                heightExplicit: height.explicit,
                ring
            });
            continue;
        }
        if (element.type === 'relation' && element.tags && element.tags.building && Array.isArray(element.members)) {
            const category = classifyBuilding(element.tags);
            const height = heightFromTags(element.tags, category);
            element.members.forEach((member, index) => {
                if (member.role && member.role !== 'outer') return;
                const ring = closeRing(member.geometry);
                if (!ring) return;
                buildings.push({
                    osmId: `r${element.id}-${member.ref || index}`,
                    name: placeName(element.tags),
                    category,
                    height: height.meters,
                    heightExplicit: height.explicit,
                    ring
                });
            });
            continue;
        }
        if (element.type === 'way' && isWalkable(element.tags) && element.geometry) {
            const coords = element.geometry
                .map(point => [Number(point.lon), Number(point.lat)])
                .filter(coord => Number.isFinite(coord[0]) && Number.isFinite(coord[1]));
            if (coords.length >= 2) highways.push({ osmId: `w${element.id}`, coords });
        }
    }
    return { buildings, highways };
}

function coordKey(coord) {
    return `${coord[0].toFixed(7)},${coord[1].toFixed(7)}`;
}

function haversineMeters(a, b) {
    const earth = 6371000;
    const lat1 = a[1] * Math.PI / 180;
    const lat2 = b[1] * Math.PI / 180;
    const dLat = lat2 - lat1;
    const dLng = (b[0] - a[0]) * Math.PI / 180;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
    return 2 * earth * Math.asin(Math.min(1, Math.sqrt(h)));
}

function polylineMeters(coords) {
    let total = 0;
    for (let i = 1; i < coords.length; i++) total += haversineMeters(coords[i - 1], coords[i]);
    return Math.round(total * 10) / 10;
}

function buildRoadEdges(highways) {
    const links = new Map();
    const pointOf = new Map();

    function addLink(fromKey, toKey, fromCoord, toCoord) {
        if (fromKey === toKey) return;
        if (!links.has(fromKey)) links.set(fromKey, new Map());
        const bucket = links.get(fromKey);
        if (!bucket.has(toKey)) bucket.set(toKey, [fromCoord, toCoord]);
        pointOf.set(fromKey, fromCoord);
        pointOf.set(toKey, toCoord);
    }

    for (const way of highways) {
        const coords = way.coords.filter((coord, index, all) => {
            if (index === 0) return true;
            return coordKey(coord) !== coordKey(all[index - 1]);
        });
        for (let i = 0; i < coords.length - 1; i++) {
            const from = coords[i];
            const to = coords[i + 1];
            addLink(coordKey(from), coordKey(to), from, to);
            addLink(coordKey(to), coordKey(from), to, from);
        }
    }

    const junctions = new Set();
    for (const [key, neighbors] of links) {
        if (neighbors.size !== 2) junctions.add(key);
    }

    const seenNode = new Set();
    for (const start of links.keys()) {
        if (seenNode.has(start) || links.get(start).size !== 2) continue;
        const cycle = [start];
        seenNode.add(start);
        let prev = start;
        let cur = [...links.get(start).keys()][0];
        let guard = 0;
        while (cur && cur !== start && !seenNode.has(cur) && guard++ < links.size + 2) {
            cycle.push(cur);
            seenNode.add(cur);
            const next = [...(links.get(cur) || new Map()).keys()].find(key => key !== prev);
            prev = cur;
            cur = next;
        }
        if (cur === start && cycle.length >= 3) {
            junctions.add(cycle[0]);
            junctions.add(cycle[Math.floor(cycle.length / 2)]);
        }
    }

    if (junctions.size === 0 && links.size > 0) {
        junctions.add(links.keys().next().value);
    }

    const edges = [];
    const seen = new Set();

    function walk(start, firstHop) {
        const keys = [start];
        let prev = start;
        let cur = firstHop;
        let guard = 0;
        while (cur && !junctions.has(cur) && guard++ < links.size + 2) {
            keys.push(cur);
            const next = [...links.get(cur).keys()].find(key => key !== prev);
            if (!next) return null;
            prev = cur;
            cur = next;
        }
        if (!cur) return null;
        keys.push(cur);
        return keys;
    }

    for (const start of junctions) {
        for (const hop of links.get(start).keys()) {
            const keys = walk(start, hop);
            if (!keys || keys.length < 2 || keys[keys.length - 1] === start) continue;
            const coords = keys.map(key => pointOf.get(key));
            const forward = keys.join(';');
            const backward = [...keys].reverse().join(';');
            const signature = forward < backward ? forward : backward;
            if (seen.has(signature)) continue;
            seen.add(signature);
            const distance = polylineMeters(coords);
            if (distance < 1) continue;
            edges.push({
                fromKey: start,
                toKey: keys[keys.length - 1],
                coords,
                distance
            });
        }
    }

    return {
        junctions: [...junctions].map(key => ({ key, coord: pointOf.get(key) })),
        edges
    };
}

function matchManualPlaces(manualPlaces, buildings) {
    const used = new Set();
    const matches = [];
    const ordered = [...buildings].sort((a, b) => Number(Boolean(b.name)) - Number(Boolean(a.name)));
    for (const building of ordered) {
        let best = null;
        for (const place of manualPlaces) {
            if (used.has(place.id) || !place.name) continue;
            const exact = normalizeName(place.name) !== '' && normalizeName(place.name) === normalizeName(building.name);
            const named = namesMatch(place.name, building.name);
            if (!named) continue;
            const score = exact ? 0 : 5;
            if (!best || score < best.score) best = { place, score };
        }
        if (!best) continue;
        used.add(best.place.id);
        matches.push({ placeId: best.place.id, building });
    }
    const matchedIds = new Set(matches.map(match => match.building.osmId));
    return {
        matches,
        fresh: buildings.filter(building => !matchedIds.has(building.osmId))
    };
}

async function ensureMapSchema(db) {
    for (const statement of SCHEMA_STATEMENTS) {
        await db.query(statement);
    }
}

module.exports = {
    CAMPUS_BBOX,
    SCHEMA_STATEMENTS,
    buildingQuery,
    highwayQuery,
    usableOverpassPayload,
    parseOsmMap,
    fetchOverpass,
    parseOverpass,
    buildRoadEdges,
    classifyBuilding,
    heightFromTags,
    namesMatch,
    pointInRing,
    haversineMeters,
    polylineMeters,
    matchManualPlaces,
    ensureMapSchema
};
