require('dotenv').config(); // 自动读取 .env 文件中的变量
const { Pool } = require('pg');
const fs = require('fs');
const path = require('path');

const pool = new Pool({
    user: process.env.DB_USER || 'postgres',
    host: process.env.DB_HOST || 'localhost',
    database: process.env.DB_NAME || 'postgres',
    password: process.env.DB_PASSWORD, // 不再写死密码
    port: process.env.DB_PORT || 5432,
});

// // 数据库连接配置
// const pool = new Pool({
//     user: 'postgres',
//     host: 'localhost',
//     database: 'postgres',
//     password: '416906', 
//     port: 5432,
// });

async function migrate() {
    const client = await pool.connect();
    try {
        console.log("开始数据迁移...");

        // 1. 获取绝对路径，读取并解析 JSON
        const jsonPath = path.join(__dirname, '../json/xtu_graph.json');
        const rawData = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));

        // 开启事务
        await client.query('BEGIN');

        // 2. 清空旧数据
        await client.query('TRUNCATE TABLE location_photos, edges, locations RESTART IDENTITY CASCADE');

        // 3. 导入地点数据 (从 rawData.nodes 读取)
        console.log("正在导入地点数据...");
        // 注意：这里要遍历 rawData.nodes 而不是 rawData 本身
        for (const loc of rawData.nodes) {
            await client.query(
                `INSERT INTO locations (id, name, category, longitude, latitude, height, description) 
                 VALUES ($1, $2, $3, $4, $5, $6, $7)`,
                [
                    loc.id,
                    loc.name,
                    loc.category || '校园建筑',
                    loc.y,                // JSON 中 y 对应经度 (112.x)
                    loc.x,                // JSON 中 x 对应纬度 (27.x)
                    loc.height ?? 10.0,   // 保留 0（广场、水面不拔高）；缺省才用 10
                    loc.desc || ''
                ]
            );
            console.log(`已导入建筑: ${loc.name}`);
        }

        // 4. 导入路网数据 (从 rawData.edges 读取)
        console.log("正在导入动态路网数据...");
        for (const edge of rawData.edges) {
            await client.query(
                `INSERT INTO edges (source_node, target_node, distance, flow_morning, flow_noon, flow_evening) 
                 VALUES ($1, $2, $3, $4, $5, $6)`,
                [
                    edge.from,
                    edge.to,
                    edge.distance,
                    edge.flow.morning,
                    edge.flow.noon,
                    edge.flow.evening
                ]
            );
        }

        // 用两端地点连成路段几何。JSON 没有弯道折点，所以目前是直线；
        // 以后 geom 里写入折点时，规划接口会原样沿着这条线画。
        console.log("正在生成路段几何...");
        await client.query(`
            UPDATE edges e
            SET geom = ST_SetSRID(
                ST_MakeLine(
                    ST_MakePoint(l1.longitude, l1.latitude),
                    ST_MakePoint(l2.longitude, l2.latitude)
                ),
                4326
            )
            FROM locations l1, locations l2
            WHERE e.source_node = l1.id
              AND e.target_node = l2.id
              AND l1.longitude IS NOT NULL
              AND l1.latitude IS NOT NULL
              AND l2.longitude IS NOT NULL
              AND l2.latitude IS NOT NULL
        `);

        await client.query(`
            SELECT setval(
                pg_get_serial_sequence('locations', 'id'),
                COALESCE((SELECT MAX(id) FROM locations), 1),
                TRUE
            )
        `);
        await client.query(`
            SELECT setval(
                pg_get_serial_sequence('edges', 'id'),
                COALESCE((SELECT MAX(id) FROM edges), 1),
                TRUE
            )
        `);

        await client.query('COMMIT');
        console.log("✅ 迁移成功！所有数据已成功转入 PostgreSQL 数据库。");

    } catch (e) {
        await client.query('ROLLBACK');
        console.error("❌ 迁移失败，已回滚更改:", e);
    } finally {
        client.release();
        await pool.end();
    }
}

migrate();