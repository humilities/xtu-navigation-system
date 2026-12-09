require('dotenv').config();
const { Pool } = require('pg');

const {
    fetchOverpass,
    parseOverpass,
    buildRoadEdges,
    matchManualPlaces,
    ensureMapSchema
} = require('./osm');

async function syncSerial(client, table) {
    const sequence = await client.query(`SELECT pg_get_serial_sequence($1, 'id') AS name`, [table]);
    const name = sequence.rows[0] && sequence.rows[0].name;
    if (!name) return;
    await client.query(
        `SELECT setval(
            $1::regclass,
            COALESCE((SELECT MAX(id) FROM ${table}), 1),
            (SELECT EXISTS (SELECT 1 FROM ${table}))
         )`,
        [name]
    );
}

function placeValues(building) {
    const name = String(building.name || '').slice(0, 100);
    const category = String(building.category || '校园建筑').slice(0, 50);
    const height = Math.min(999.99, Math.max(0, Number(building.height) || 0));
    return {
        name,
        category,
        height: Math.round(height * 100) / 100,
        osmId: String(building.osmId),
        heightExplicit: Boolean(building.heightExplicit),
        geojson: JSON.stringify({ type: 'Polygon', coordinates: [building.ring] })
    };
}

async function withSavepoint(client, label, fn) {
    await client.query('SAVEPOINT place_row');
    try {
        await fn();
        await client.query('RELEASE SAVEPOINT place_row');
        return true;
    } catch (err) {
        await client.query('ROLLBACK TO SAVEPOINT place_row');
        console.warn(`跳过${label}：${err.message}`);
        return false;
    }
}

async function columnExists(db, table, column) {
    const result = await db.query(
        `SELECT 1 FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2`,
        [table, column]
    );
    return result.rows.length > 0;
}

async function importOsm(pool) {
    await ensureMapSchema(pool);
    const raw = await fetchOverpass();
    const parsed = parseOverpass(raw);
    const seenBuilding = new Set();
    parsed.buildings = parsed.buildings.filter(building => {
        if (seenBuilding.has(building.osmId)) return false;
        seenBuilding.add(building.osmId);
        return true;
    });
    const roads = buildRoadEdges(parsed.highways);
    if (parsed.buildings.length === 0 || roads.junctions.length === 0) {
        throw new Error('校园范围内没有足够的建筑或步行路，未写入数据库');
    }

    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        // 路口和全部路段每次重建。地点、点评、照片、失物招领保留。
        await client.query(`DELETE FROM locations WHERE kind = 'junction'`);
        await client.query(`DELETE FROM edges`);
        // 旧的 migrate 用指定 id 导入，序号会停在 1，接着插入就会撞上 locations_pkey。
        await syncSerial(client, 'locations');
        await syncSerial(client, 'edges');

        const manual = await client.query(
            `SELECT id, name, longitude AS lng, latitude AS lat, height, category
             FROM locations
             WHERE COALESCE(kind, 'place') <> 'junction'`
        );
        const manualPlaces = manual.rows.map(row => ({
            id: row.id,
            name: row.name,
            lng: row.lng == null ? null : Number(row.lng),
            lat: row.lat == null ? null : Number(row.lat),
            height: row.height == null ? null : Number(row.height),
            category: row.category
        }));
        const { matches, fresh } = matchManualPlaces(manualPlaces, parsed.buildings);

        let written = 0;
        let skipped = 0;
        for (const match of matches) {
            const existing = manualPlaces.find(place => place.id === match.placeId);
            const ok = await withSavepoint(client, match.building.name || match.building.osmId, () =>
                updatePlace(client, match.placeId, match.building, existing)
            );
            if (ok) written += 1;
            else skipped += 1;
        }
        for (const building of fresh) {
            const ok = await withSavepoint(client, building.name || building.osmId, () =>
                insertPlace(client, building)
            );
            if (ok) written += 1;
            else skipped += 1;
        }
        if (written === 0) {
            throw new Error('没有建筑写入成功');
        }

        const keepIds = parsed.buildings.map(building => building.osmId);
        const removed = await client.query(
            `DELETE FROM locations AS place
             WHERE place.kind = 'place'
               AND place.osm_id IS NOT NULL
               AND NOT (place.osm_id = ANY($1::text[]))
               AND NOT EXISTS (SELECT 1 FROM location_photos photo WHERE photo.location_id = place.id)
               AND NOT EXISTS (SELECT 1 FROM location_reviews review WHERE review.location_id = place.id)
               AND NOT EXISTS (SELECT 1 FROM lost_and_found item WHERE item.location_id = place.id)`,
            [keepIds]
        );

        const idByKey = new Map();
        for (let offset = 0; offset < roads.junctions.length; offset += 200) {
            const chunk = roads.junctions.slice(offset, offset + 200);
            const inserted = await client.query(
                `INSERT INTO locations (name, category, longitude, latitude, height, description, osm_id, kind)
                 SELECT '', 'junction', lng, lat, 0, '', osm_id, 'junction'
                 FROM unnest($1::float8[], $2::float8[], $3::text[]) AS point(lng, lat, osm_id)
                 RETURNING id, osm_id`,
                [
                    chunk.map(item => item.coord[0]),
                    chunk.map(item => item.coord[1]),
                    chunk.map(item => `j${item.key}`)
                ]
            );
            for (const row of inserted.rows) {
                idByKey.set(row.osm_id.slice(1), row.id);
            }
        }

        const edgeRows = roads.edges
            .map(edge => ({
                source: idByKey.get(edge.fromKey),
                target: idByKey.get(edge.toKey),
                distance: edge.distance,
                coords: edge.coords
            }))
            .filter(edge => edge.source && edge.target && edge.source !== edge.target);
        await insertEdges(client, edgeRows);

        if (edgeRows.length === 0) {
            throw new Error('没有生成可通行的路段');
        }

        const connectors = await client.query(
            `INSERT INTO edges (source_node, target_node, distance, flow_morning, flow_noon, flow_evening, origin, geom)
             SELECT place.id, junction.id,
                    round(ST_Distance(place.geog, junction.geog)::numeric, 1),
                    1, 1, 1, 'osm',
                    ST_MakeLine(place.pt, junction.pt)
             FROM (
                 SELECT id,
                        ST_SetSRID(ST_MakePoint(longitude, latitude), 4326) AS pt,
                        ST_SetSRID(ST_MakePoint(longitude, latitude), 4326)::geography AS geog
                 FROM locations
                 WHERE COALESCE(kind, 'place') <> 'junction'
                   AND longitude IS NOT NULL
                   AND latitude IS NOT NULL
             ) AS place
             JOIN LATERAL (
                 SELECT id, ST_SetSRID(ST_MakePoint(longitude, latitude), 4326) AS pt,
                        ST_SetSRID(ST_MakePoint(longitude, latitude), 4326)::geography AS geog
                 FROM locations
                 WHERE kind = 'junction'
                 ORDER BY ST_SetSRID(ST_MakePoint(longitude, latitude), 4326) <-> place.pt
                 LIMIT 1
             ) AS junction ON ST_DWithin(place.geog, junction.geog, 200)`
        );
        if (connectors.rowCount === 0) {
            throw new Error('没有建筑能接到附近的步行路');
        }

        await client.query('COMMIT');
        return {
            buildings: parsed.buildings.length,
            matched: matches.length,
            added: fresh.length,
            written,
            skipped,
            removed: removed.rowCount,
            junctions: roads.junctions.length,
            roads: edgeRows.length,
            connectors: connectors.rowCount
        };
    } catch (err) {
        await client.query('ROLLBACK');
        throw err;
    } finally {
        client.release();
    }
}

async function updatePlace(client, id, building, existing) {
    const values = placeValues(building);
    const keepHeight = !building.heightExplicit && existing && existing.height != null;
    const keepCategory = existing && existing.category && existing.category !== '校园建筑';
    await client.query(
        `UPDATE locations SET
            osm_id = $2::text,
            kind = 'place',
            name = CASE
                WHEN btrim($3::text) <> '' AND (name IS NULL OR btrim(name) = '') THEN $3::varchar(100)
                ELSE name
            END,
            category = CASE WHEN $4::boolean THEN category ELSE $5::varchar(50) END,
            height = CASE WHEN $6::boolean THEN height ELSE $7::numeric END,
            footprint = ST_Multi(ST_CollectionExtract(ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON($8::text), 4326)), 3)),
            longitude = ST_X(ST_Centroid(ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON($8::text), 4326))))::numeric(10,7),
            latitude = ST_Y(ST_Centroid(ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON($8::text), 4326))))::numeric(10,7)
         WHERE id = $1::int`,
        [
            id,
            values.osmId,
            values.name,
            keepCategory,
            values.category,
            keepHeight,
            values.height,
            values.geojson
        ]
    );
}

async function insertPlace(client, building) {
    const values = placeValues(building);
    await client.query(
        `INSERT INTO locations (name, category, longitude, latitude, height, description, osm_id, kind, footprint)
         SELECT $1::varchar(100), $2::varchar(50),
                ST_X(center)::numeric(10,7), ST_Y(center)::numeric(10,7),
                $3::numeric, ''::text, $4::text, 'place',
                ST_Multi(ST_CollectionExtract(geom, 3))
         FROM (
            SELECT ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON($5::text), 4326)) AS geom,
                   ST_Centroid(ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON($5::text), 4326))) AS center
         ) AS shape
         ON CONFLICT (osm_id) DO UPDATE SET
            name = CASE WHEN EXCLUDED.name <> '' THEN EXCLUDED.name ELSE locations.name END,
            category = CASE WHEN locations.category IS NULL OR locations.category = '校园建筑' THEN EXCLUDED.category ELSE locations.category END,
            height = CASE WHEN $6::boolean THEN EXCLUDED.height ELSE locations.height END,
            footprint = EXCLUDED.footprint,
            longitude = EXCLUDED.longitude,
            latitude = EXCLUDED.latitude,
            kind = 'place'`,
        [
            values.name,
            values.category,
            values.height,
            values.osmId,
            values.geojson,
            values.heightExplicit
        ]
    );
}

async function insertEdges(client, edges) {
    for (let offset = 0; offset < edges.length; offset += 200) {
        const chunk = edges.slice(offset, offset + 200);
        await client.query(
            `INSERT INTO edges (source_node, target_node, distance, flow_morning, flow_noon, flow_evening, origin, geom)
             SELECT source_node, target_node, distance, 1, 1, 1, 'osm',
                    ST_SetSRID(ST_GeomFromGeoJSON(geom), 4326)
             FROM unnest($1::int[], $2::int[], $3::numeric[], $4::text[])
                  AS edge(source_node, target_node, distance, geom)`,
            [
                chunk.map(edge => edge.source),
                chunk.map(edge => edge.target),
                chunk.map(edge => edge.distance),
                chunk.map(edge => JSON.stringify({ type: 'LineString', coordinates: edge.coords }))
            ]
        );
    }
}

async function main() {
    const pool = new Pool({
        user: process.env.DB_USER || 'postgres',
        host: process.env.DB_HOST || 'localhost',
        database: process.env.DB_NAME || 'postgres',
        password: process.env.DB_PASSWORD,
        port: process.env.DB_PORT || 5432
    });
    try {
        if (!(await columnExists(pool, 'locations', 'id'))) {
            throw new Error('还没有 locations 表。请先执行根目录的 sql-exe-his.txt');
        }
        console.log('正在从 OpenStreetMap 读取湘大校园…');
        const summary = await importOsm(pool);
        console.log(`完成：建筑 ${summary.buildings} 栋（写入 ${summary.written}，跳过 ${summary.skipped}，沿用已有地点 ${summary.matched}，移除过期 ${summary.removed}）`);
        console.log(`路网路口 ${summary.junctions} 个，路段 ${summary.roads} 条，建筑接入 ${summary.connectors} 条`);
        console.log('点评、照片和失物招领已保留。手画的旧路段已替换成步行路。');
    } finally {
        await pool.end().catch(() => {});
    }
}

if (require.main === module) {
    main().catch(err => {
        console.error('同步失败：', err.message);
        process.exitCode = 1;
    });
}

module.exports = { importOsm };
