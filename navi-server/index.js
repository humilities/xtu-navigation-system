require('dotenv').config();
const { Pool } = require('pg');
const express = require('express');
const cors = require('cors');
const path = require('path');
const multer = require('multer');
const { findShortestPath, assembleRouteGeometry } = require('./navigation');
const { ensureMapSchema } = require('./osm');
const { importOsm } = require('./import-osm');

const app = express();
const upload = multer({ dest: 'uploads/' });

// --- 数据库连接配置 ---
const pool = new Pool({
    user: process.env.DB_USER || 'postgres',
    host: process.env.DB_HOST || 'localhost',
    database: process.env.DB_NAME || 'postgres',
    password: process.env.DB_PASSWORD,
    port: process.env.DB_PORT || 5432,
});

pool.query('SELECT NOW()', (err, res) => {
    if (err) console.error('❌ 数据库连接失败：', err.message);
    else console.log('✅ 数据库连接成功！当前时间：', res.rows[0].now);
});

// --- 中间件配置 ---
app.use(cors());
app.use(express.json());

app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

// 2. 【核心新增】托管整个前端静态资源 (index.html, css, js, assets 等)
// 因为你的 index.js 在 navi-server 里，而 index.html 在根目录，所以用 '..' 向上跳一级
app.use(express.static(path.join(__dirname, '../3d')));

// 3. 【核心新增】显式定义根路径路由，确保访问 localhost:3000 直接显示地图
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, '..', 'index.html'));
});

// 管理员权限验证中间件 (核心：门卫)
const adminAuth = (req, res, next) => {
    const token = req.headers['x-admin-token'];
    if (token && token === process.env.ADMIN_SECRET_KEY) {
        next();
    } else {
        console.warn(`🚨 未授权尝试！来源 IP: ${req.ip}`);
        res.status(403).json({ error: '权限不足：只有湘大导航系统管理员可操作' });
    }
};

// ==========================================
// 1. 公共接口 (所有人可用)
// ==========================================

// 获取所有建筑 (用于地图渲染)。路口只参与算路，不返回给地图。
app.get('/api/map/buildings', async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT id, name, category, description, longitude, latitude, height, kind,
                   ST_AsGeoJSON(footprint) AS footprint
            FROM locations
            WHERE COALESCE(kind, 'place') <> 'junction'
            ORDER BY id ASC
        `);
        res.json(result.rows);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: '无法获取建筑列表' });
    }
});

// 搜索接口：支持模糊匹配并对齐前端字段名
// ⚠️ 必须在 /api/locations/:id 之前注册，否则 Express 会把 'search' 当作 :id 参数
app.get('/api/locations/search', async (req, res) => {
    const { keyword } = req.query;
    if (!keyword) return res.json([]);
    try {
        const query = `
            SELECT id, name, category, longitude as lng, latitude as lat
            FROM locations
            WHERE COALESCE(kind, 'place') <> 'junction'
              AND name IS NOT NULL
              AND btrim(name) <> ''
              AND (name ILIKE $1 OR description ILIKE $1)
            ORDER BY (lower(name) = lower($2)) DESC, char_length(name) ASC, id ASC
            LIMIT 8
        `;
        const result = await pool.query(query, [`%${keyword}%`, keyword]);
        res.json(result.rows); // 确保返回的是 [{id, name, lng, lat}, ...]
    } catch (err) {
        console.error('搜索出错:', err);
        res.status(500).json({ error: '服务器内部错误' });
    }
});

// 获取地点详情 (聚合照片、评论、失物)
// ⚠️ 必须在 /api/locations/search 之后注册，避免路由冲突
app.get('/api/locations/:id', async (req, res) => {
    const { id } = req.params;
    try {
        const query = `
            SELECT l.*,
                COALESCE((SELECT json_agg(p) FROM location_photos p WHERE p.location_id = l.id), '[]') as photos,
                COALESCE((SELECT json_agg(r) FROM location_reviews r WHERE r.location_id = l.id AND r.status = 1), '[]') as reviews,
                COALESCE((SELECT json_agg(lf) FROM lost_and_found lf WHERE lf.location_id = l.id AND lf.status = 1), '[]') as lost_found
            FROM locations l WHERE l.id = $1
        `;
        const result = await pool.query(query, [id]);
        if (result.rows.length === 0) return res.status(404).json({ message: '地点不存在' });
        res.json(result.rows[0]);
    } catch (err) {
        res.status(500).send('服务器内部错误');
    }
});

// 路径规划
app.get('/api/navigation/route', async (req, res) => {
    const { start, end } = req.query;
    // 转换并检查是否为有效数字
    const startId = parseInt(start);
    const endId = parseInt(end);

    if (isNaN(startId) || isNaN(endId)) {
        return res.status(400).json({ message: '起点或终点ID无效' });
    }

    try {
        const hour = new Date().getHours();
        let costField = 'flow_noon';
        if (hour >= 6 && hour < 11) costField = 'flow_morning';
        else if (hour >= 17 && hour < 22) costField = 'flow_evening';
        const weightColumn = {
            flow_morning: 'cost_morning',
            flow_noon: 'cost_noon',
            flow_evening: 'cost_evening'
        }[costField];

        const { rows: edges } = await pool.query(
            `SELECT source_node, target_node, COALESCE(${weightColumn}, distance, 1) AS weight FROM view_bidirectional_paths`
        );
        const result = findShortestPath(edges, startId, endId);

        if (startId === endId) {
            return res.status(404).json({ message: '起点和终点是同一个地点' });
        }
        if (!result.nodes || result.nodes.length < 2) {
            return res.status(404).json({ message: '这两点之间没有可通行的路线' });
        }

        const { rows: placeRows } = await pool.query(
            `SELECT id, name, longitude as lng, latitude as lat FROM locations WHERE id = ANY($1)`,
            [result.nodes]
        );
        const placeById = new Map(placeRows.map(row => [Number(row.id), {
            id: Number(row.id),
            name: row.name,
            lng: row.lng == null ? null : Number(row.lng),
            lat: row.lat == null ? null : Number(row.lat)
        }]));
        const waypoints = result.nodes
            .map(id => placeById.get(Number(id)))
            .filter(point => point && point.name);

        const { rows: edgeRows } = await pool.query(
            `SELECT source_node, target_node, distance, ST_AsGeoJSON(geom) AS geom
             FROM edges
             WHERE source_node = ANY($1::int[]) AND target_node = ANY($1::int[])`,
            [result.nodes]
        );
        const assembled = assembleRouteGeometry(result.nodes, [...placeById.values()], edgeRows);
        if (!assembled || assembled.coordinates.length < 2) {
            return res.status(404).json({ message: '路径坐标不完整' });
        }

        res.json({
            period: costField,
            pathNodes: result.nodes,
            waypoints,
            coordinates: assembled.coordinates,
            distanceMeters: assembled.distanceMeters,
            totalCost: result.cost
        });
    } catch (err) {
        console.error('路径计算失败:', err);
        res.status(500).json({ message: '路径计算失败' });
    }
});

// 获取所有路径连线 (用于地图初始化显示)
app.get('/api/map/edges', async (req, res) => {
    try {
        const query = `
            SELECT p.source_node, p.target_node, 
                   l1.longitude as start_lng, l1.latitude as start_lat,
                   l2.longitude as end_lng, l2.latitude as end_lat,
                   p.flow_noon as flow_weight
            FROM view_bidirectional_paths p
            JOIN locations l1 ON p.source_node = l1.id
            JOIN locations l2 ON p.target_node = l2.id
        `;
        const { rows } = await pool.query(query);
        res.json(rows);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: '无法获取路径数据' });
    }
});

// ==========================================
// 2. 用户投稿接口 (所有人可用，默认 status=0)
// ==========================================

app.post('/api/reviews', async (req, res) => {
    const { location_id, user_nickname, rating, comment } = req.body;
    if (!location_id || !rating || !comment) return res.status(400).json({ error: '信息不完整' });
    try {
        await pool.query(
            `INSERT INTO location_reviews (location_id, user_nickname, rating, comment, status) VALUES ($1, $2, $3, $4, 0)`,
            [location_id, user_nickname || '匿名同学', rating, comment]
        );
        res.json({ message: '评价提交成功，等待管理员审核' });
    } catch (err) {
        res.status(500).json({ error: '提交失败' });
    }
});

app.post('/api/lost-found', async (req, res) => {
    const { location_id, type, item_name, description, contact } = req.body;
    try {
        await pool.query(
            `INSERT INTO lost_and_found (location_id, type, item_name, description, contact, status) VALUES ($1, $2, $3, $4, $5, 0)`,
            [location_id, type, item_name, description, contact]
        );
        res.json({ message: '信息已记录，待审核' });
    } catch (err) {
        res.status(500).json({ error: '发布失败' });
    }
});

// ==========================================
// 3. 管理员接口 (需要 adminAuth 验证)
// ==========================================

// 获取所有待审核内容
app.get('/api/admin/pending', adminAuth, async (req, res) => {
    try {
        const reviews = await pool.query('SELECT * FROM location_reviews WHERE status = 0');
        const lostFound = await pool.query('SELECT * FROM lost_and_found WHERE status = 0');
        res.json({ pending_reviews: reviews.rows, pending_lost_found: lostFound.rows });
    } catch (err) {
        res.status(500).json({ error: '获取列表失败' });
    }
});

// 通用一键审核通过
app.patch('/api/admin/approve/:type/:id', adminAuth, async (req, res) => {
    const { type, id } = req.params;
    const tableMap = { 'reviews': 'location_reviews', 'lost-found': 'lost_and_found' };
    if (!tableMap[type]) return res.status(400).json({ error: '无效类型' });

    try {
        await pool.query(`UPDATE ${tableMap[type]} SET status = 1 WHERE id = $1`, [id]);
        res.json({ message: '审核已通过' });
    } catch (err) {
        res.status(500).json({ error: '操作失败' });
    }
});

// 更新地点信息
app.put('/api/admin/locations/:id', adminAuth, async (req, res) => {
    const { id } = req.params;
    const { name, longitude, latitude, height, description, category } = req.body;
    try {
        const query = `UPDATE locations SET name=COALESCE($1,name), longitude=COALESCE($2,longitude), latitude=COALESCE($3,latitude), 
                       height=COALESCE($4,height), description=COALESCE($5,description), category=COALESCE($6,category) WHERE id=$7`;
        await pool.query(query, [name, longitude, latitude, height, description, category, id]);
        res.json({ message: '地点更新成功' });
    } catch (err) {
        res.status(500).json({ error: '更新失败' });
    }
});

// 删除评论
app.delete('/api/admin/reviews/:id', adminAuth, async (req, res) => {
    try {
        await pool.query('DELETE FROM location_reviews WHERE id = $1', [req.params.id]);
        res.json({ message: '已删除' });
    } catch (err) {
        res.status(500).json({ error: '删除失败' });
    }
});

// 删除失物招领（管理员拒绝时使用）
app.delete('/api/admin/lost-found/:id', adminAuth, async (req, res) => {
    try {
        await pool.query('DELETE FROM lost_and_found WHERE id = $1', [req.params.id]);
        res.json({ message: '已删除' });
    } catch (err) {
        res.status(500).json({ error: '删除失败' });
    }
});

// 管理员上传照片
app.post('/api/admin/locations/:id/photo', adminAuth, upload.single('image'), async (req, res) => {
    const imageUrl = `/uploads/${req.file.filename}`;
    try {
        await pool.query('INSERT INTO location_photos (location_id, url) VALUES ($1, $2)', [req.params.id, imageUrl]);
        res.json({ success: true, url: imageUrl });
    } catch (err) {
        res.status(500).json({ error: '图片保存失败' });
    }
});


// 删除照片
app.delete('/api/admin/photos/:id', adminAuth, async (req, res) => {
    try {
        const { rows } = await pool.query('SELECT url FROM location_photos WHERE id = $1', [req.params.id]);
        if (rows.length === 0) return res.status(404).json({ error: '照片不存在' });
        await pool.query('DELETE FROM location_photos WHERE id = $1', [req.params.id]);
        res.json({ message: '照片已删除' });
    } catch (err) {
        res.status(500).json({ error: '删除失败' });
    }
});

// 新增建筑/地点
// ⚠️ Bug3修复：locations.id 如果不是 SERIAL/SEQUENCE，需要手动取最大ID+1
// 若你的表已经是 SERIAL，这里的写法也完全兼容（COALESCE MAX+1 fallback）
app.post('/api/admin/locations', adminAuth, async (req, res) => {
    const { name, longitude, latitude, height, description, category } = req.body;
    if (!name || longitude == null || latitude == null) {
        return res.status(400).json({ error: '名称、经度、纬度为必填项' });
    }
    try {
        // 先尝试不指定ID让数据库自增（SERIAL表）
        // 若报主键冲突，说明序列与数据不同步，则手动用 MAX(id)+1
        let result;
        try {
            result = await pool.query(
                `INSERT INTO locations (name, longitude, latitude, height, description, category)
                 VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
                [name, longitude, latitude, height || 0, description || '', category || '']
            );
        } catch (innerErr) {
            if (innerErr.code === '23505') {
                // 序列与表数据不同步：手动修复序列后重试
                await pool.query(`SELECT setval(pg_get_serial_sequence('locations','id'), (SELECT MAX(id) FROM locations))`);
                result = await pool.query(
                    `INSERT INTO locations (name, longitude, latitude, height, description, category)
                     VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
                    [name, longitude, latitude, height || 0, description || '', category || '']
                );
            } else {
                throw innerErr;
            }
        }
        res.json({ message: '建筑新增成功', location: result.rows[0] });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: '新增失败：' + err.message });
    }
});

// 删除建筑（级联删除照片、评价、失物招领、边）
app.delete('/api/admin/locations/:id', adminAuth, async (req, res) => {
    const { id } = req.params;
    try {
        await pool.query('DELETE FROM location_photos  WHERE location_id = $1', [id]);
        await pool.query('DELETE FROM location_reviews WHERE location_id = $1', [id]);
        await pool.query('DELETE FROM lost_and_found   WHERE location_id = $1', [id]);
        await pool.query('DELETE FROM edges WHERE source_node = $1 OR target_node = $1', [id]);
        await pool.query('DELETE FROM locations WHERE id = $1', [id]);
        res.json({ message: '建筑及关联数据已删除' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: '删除失败' });
    }
});

// Bug1：获取指定地点已发布（status=1）的评价和失物招领（供管理员删除）
app.get('/api/admin/location/:id/published', adminAuth, async (req, res) => {
    const { id } = req.params;
    try {
        const reviews   = await pool.query('SELECT * FROM location_reviews WHERE location_id=$1 AND status=1 ORDER BY id DESC', [id]);
        const lostFound = await pool.query('SELECT * FROM lost_and_found   WHERE location_id=$1 AND status=1 ORDER BY id DESC', [id]);
        res.json({ reviews: reviews.rows, lost_found: lostFound.rows });
    } catch (err) {
        res.status(500).json({ error: '获取失败' });
    }
});

// Bug2修复：edges表若无id列，用 ROW_NUMBER() 生成虚拟序号；同时兼容有id列的情况
app.get('/api/admin/edges', adminAuth, async (req, res) => {
    try {
        // 先检查 edges 表是否有 id 列
        const colCheck = await pool.query(`
            SELECT column_name FROM information_schema.columns
            WHERE table_schema='public' AND table_name='edges' AND column_name='id'
        `);
        let query;
        // edges 表有 id 列（图3数据库截图已确认）
        if (colCheck.rows.length > 0) {
            query = `
                SELECT e.id, e.source_node, e.target_node,
                       l1.name AS source_name, l2.name AS target_name,
                       e.flow_morning, e.flow_noon, e.flow_evening
                FROM edges e
                JOIN locations l1 ON e.source_node = l1.id
                JOIN locations l2 ON e.target_node = l2.id
                ORDER BY e.id ASC
            `;
        } else {
            // 无id列兜底：用 ROW_NUMBER()
            query = `
                SELECT ROW_NUMBER() OVER (ORDER BY e.source_node, e.target_node) AS id,
                       e.source_node, e.target_node,
                       l1.name AS source_name, l2.name AS target_name,
                       e.flow_morning, e.flow_noon, e.flow_evening
                FROM edges e
                JOIN locations l1 ON e.source_node = l1.id
                JOIN locations l2 ON e.target_node = l2.id
                ORDER BY e.source_node, e.target_node
            `;
        }
        const { rows } = await pool.query(query);
        res.json(rows);
    } catch (err) {
        console.error('获取边列表出错:', err.message);
        res.status(500).json({ error: '获取边列表失败：' + err.message });
    }
});

// 新增边（兼容有/无id列的edges表）
app.post('/api/admin/edges', adminAuth, async (req, res) => {
    const { source_node, target_node, flow_morning, flow_noon, flow_evening } = req.body;
    if (!source_node || !target_node) {
        return res.status(400).json({ error: '起点ID和终点ID为必填项' });
    }
    try {
        await pool.query(
            `INSERT INTO edges (source_node, target_node, flow_morning, flow_noon, flow_evening)
             VALUES ($1, $2, $3, $4, $5)`,
            [source_node, target_node,
             flow_morning ?? 1, flow_noon ?? 1, flow_evening ?? 1]
        );
        res.json({ message: '边新增成功' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: '新增失败：' + err.message });
    }
});

// 更新边权重（兼容有/无id列；id格式同删除接口）
app.put('/api/admin/edges/:id', adminAuth, async (req, res) => {
    const raw = decodeURIComponent(req.params.id); // 前端用encodeURIComponent编码了':'
    const { flow_morning, flow_noon, flow_evening } = req.body;
    try {
        let q, params;
        if (raw.includes(':')) {
            const [src, tgt] = raw.split(':').map(Number);
            q = `UPDATE edges SET
                flow_morning = COALESCE($1, flow_morning),
                flow_noon    = COALESCE($2, flow_noon),
                flow_evening = COALESCE($3, flow_evening)
             WHERE source_node=$4 AND target_node=$5`;
            params = [flow_morning, flow_noon, flow_evening, src, tgt];
        } else {
            q = `UPDATE edges SET
                flow_morning = COALESCE($1, flow_morning),
                flow_noon    = COALESCE($2, flow_noon),
                flow_evening = COALESCE($3, flow_evening)
             WHERE id = $4`;
            params = [flow_morning, flow_noon, flow_evening, parseInt(raw)];
        }
        await pool.query(q, params);
        res.json({ message: '边权重更新成功' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: '更新失败：' + err.message });
    }
});


// 删除边（兼容有/无id列；前端传 source_node:target_node 格式或纯id）
app.delete('/api/admin/edges/:id', adminAuth, async (req, res) => {
    const raw = decodeURIComponent(req.params.id); // 前端用encodeURIComponent编码了':'
    try {
        if (raw.includes(':')) {
            // 无id列时：前端传 "srcId:tgtId"
            const [src, tgt] = raw.split(':').map(Number);
            await pool.query('DELETE FROM edges WHERE source_node=$1 AND target_node=$2', [src, tgt]);
        } else {
            await pool.query('DELETE FROM edges WHERE id=$1', [parseInt(raw)]);
        }
        res.json({ message: '边已删除' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: '删除失败：' + err.message });
    }
});

let osmImporting = false;
app.post('/api/admin/import-osm', adminAuth, async (req, res) => {
    if (osmImporting) return res.status(409).json({ error: '同步正在进行，请稍后再试' });
    osmImporting = true;
    try {
        const summary = await importOsm(pool);
        res.json({
            message: `已同步 ${summary.buildings} 栋建筑、${summary.roads} 条步行路。点评、照片和失物招领都还在。`,
            ...summary
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: err.message || '同步失败' });
    } finally {
        osmImporting = false;
    }
});

// --- 启动服务器 ---
const PORT = 3000;
ensureMapSchema(pool)
    .catch(err => console.error('地图字段检查失败：', err.message))
    .finally(() => {
        app.listen(PORT, () => {
            console.log(`🚀 湘大导航系统后端运行在 http://localhost:${PORT}`);
        });
    });