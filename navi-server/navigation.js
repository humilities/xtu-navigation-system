const createGraph = require('ngraph.graph');
const path = require('ngraph.path');

/**
 * 核心算法函数
 * @param {Array} edges - 从数据库 view_bidirectional_paths 查出的边数据
 * @param {Number} startNode - 起点 ID
 * @param {Number} endNode - 终点 ID
 */
function findShortestPath(edges, startNode, endNode) {
    const g = createGraph();

    // 1. 构建内存图
    edges.forEach(edge => {
        // 使用视图计算好的权重字段
        g.addLink(edge.source_node, edge.target_node, { weight: parseFloat(edge.weight) });
    });

    // 2. 初始化 A*（未提供启发式，行为与 Dijkstra 相同）
    // 图里没有的地点直接视为无路，避免 ngraph 抛出 toId is not defined
    if (!g.getNode(startNode) || !g.getNode(endNode)) {
        return { nodes: [], cost: 0 };
    }

    const pathFinder = path.aStar(g, {
        distance(fromNode, toNode, link) {
            return link.data.weight; // 返回动态拥挤度权重
        }
    });

    // 3. 计算路径
    const foundPath = pathFinder.find(startNode, endNode);
    
    // 4. 处理结果 (将节点列表反转，因为算法通常是从终点往回找)
    return {
        nodes: foundPath.map(node => parseInt(node.id)).reverse(),
        // 这里的 distance 实际上是经过权重加权后的“代价”
        cost: foundPath.reduce((acc, node, idx) => {
            if (idx === 0) return 0;
            const link = g.getLink(foundPath[idx-1].id, node.id);
            return acc + link.data.weight;
        }, 0)
    };
}

/**
 * 按路径顺序拼接每条边的几何。
 * 边若是反向存储，坐标反过来再接上。geom 为空时退回两端节点的直线。
 * @returns {{coordinates: number[][], distanceMeters: number } | null}
 */
function assembleRouteGeometry(pathNodes, waypoints, edgeRows) {
    const byId = new Map(waypoints.map(point => [Number(point.id), point]));
    const edgeMap = new Map();
    for (const edge of edgeRows) {
        edgeMap.set(`${Number(edge.source_node)}:${Number(edge.target_node)}`, edge);
    }

    const coordinates = [];
    let distanceMeters = 0;

    for (let i = 0; i < pathNodes.length - 1; i++) {
        const fromId = Number(pathNodes[i]);
        const toId = Number(pathNodes[i + 1]);
        let edge = edgeMap.get(`${fromId}:${toId}`);
        let reversed = false;
        if (!edge) {
            edge = edgeMap.get(`${toId}:${fromId}`);
            reversed = Boolean(edge);
        }

        let segment = segmentFromGeom(edge, reversed);
        if (!segment) {
            const from = byId.get(fromId);
            const to = byId.get(toId);
            if (!from || !to || from.lng == null || to.lng == null || from.lat == null || to.lat == null) {
                return null;
            }
            segment = [
                [Number(from.lng), Number(from.lat)],
                [Number(to.lng), Number(to.lat)]
            ];
        }

        if (edge && edge.distance != null && edge.distance !== '') {
            distanceMeters += Number(edge.distance) || 0;
        }

        if (coordinates.length > 0 && segment.length > 0 && samePoint(coordinates[coordinates.length - 1], segment[0])) {
            segment = segment.slice(1);
        }
        coordinates.push(...segment);
    }

    return { coordinates, distanceMeters };
}

function segmentFromGeom(edge, reversed) {
    if (!edge || edge.geom == null || edge.geom === '') return null;
    let geo = edge.geom;
    if (typeof geo === 'string') {
        try {
            geo = JSON.parse(geo);
        } catch (_) {
            return null;
        }
    }
    if (!geo || geo.type !== 'LineString' || !Array.isArray(geo.coordinates) || geo.coordinates.length < 2) {
        return null;
    }
    const segment = geo.coordinates.map(coord => [Number(coord[0]), Number(coord[1])]);
    if (reversed) segment.reverse();
    return segment;
}

function samePoint(a, b) {
    return Math.abs(a[0] - b[0]) < 1e-9 && Math.abs(a[1] - b[1]) < 1e-9;
}

module.exports = { findShortestPath, assembleRouteGeometry };