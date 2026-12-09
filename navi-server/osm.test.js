const {
    parseOverpass,
    buildRoadEdges,
    classifyBuilding,
    heightFromTags,
    namesMatch,
    matchManualPlaces,
    pointInRing,
    polylineMeters,
    usableOverpassPayload,
    parseOsmMap
} = require('./osm');

function assert(condition, message) {
    if (!condition) throw new Error(message);
}

const library = classifyBuilding({ building: 'yes', name: '湘潭大学图书馆' });
assert(library === 'teaching', 'library category ' + library);
const dorm = classifyBuilding({ building: 'yes', name: '琴湖公寓' });
assert(dorm === 'dormitory', 'dorm category ' + dorm);
const lake = heightFromTags({ name: '画眉潭' }, 'landmark');
assert(lake.meters === 0 && lake.explicit === false, 'lake height');
const levels = heightFromTags({ 'building:levels': '6', name: '逸夫楼' }, 'teaching');
assert(levels.explicit === true && levels.meters === 19.2, 'levels ' + levels.meters);
assert(namesMatch('湘潭大学图书馆', '图书馆'), 'name contains');

const parsed = parseOverpass({
    elements: [
        {
            type: 'way',
            id: 10,
            tags: { building: 'yes', name: '图书馆', 'building:levels': '5' },
            geometry: [
                { lon: 112.85, lat: 27.88 },
                { lon: 112.851, lat: 27.88 },
                { lon: 112.851, lat: 27.881 },
                { lon: 112.85, lat: 27.881 },
                { lon: 112.85, lat: 27.88 }
            ]
        },
        {
            type: 'way',
            id: 20,
            tags: { highway: 'footway' },
            geometry: [
                { lon: 0, lat: 0 },
                { lon: 0.001, lat: 0 },
                { lon: 0.002, lat: 0 }
            ]
        },
        {
            type: 'way',
            id: 21,
            tags: { highway: 'footway' },
            geometry: [
                { lon: 0.001, lat: 0 },
                { lon: 0.001, lat: 0.001 }
            ]
        },
        {
            type: 'way',
            id: 22,
            tags: { highway: 'motorway' },
            geometry: [
                { lon: 0, lat: 0 },
                { lon: 1, lat: 1 }
            ]
        }
    ]
});
assert(parsed.buildings.length === 1, 'one building');
assert(parsed.buildings[0].height === 16, '5 levels * 3.2');
assert(parsed.highways.length === 2, 'walkable ways only');

const straight = buildRoadEdges([{
    osmId: 'w1',
    coords: [[0, 0], [0.001, 0], [0.002, 0]]
}]);
assert(straight.junctions.length === 2, 'straight junctions ' + straight.junctions.length);
assert(straight.edges.length === 1, 'straight edges ' + straight.edges.length);
assert(straight.edges[0].coords.length === 3, 'straight keeps bend points');
assert(straight.edges[0].distance > 100, 'straight distance ' + straight.edges[0].distance);

const tee = buildRoadEdges(parsed.highways);
assert(tee.edges.length === 3, 'tee edges ' + tee.edges.length);
assert(tee.junctions.length === 4, 'tee junctions ' + tee.junctions.length);

const square = buildRoadEdges([{
    osmId: 'w2',
    coords: [[0, 0], [0.001, 0], [0.001, 0.001], [0, 0.001], [0, 0]]
}]);
assert(square.edges.length === 2, 'cycle split ' + square.edges.length);
assert(polylineMeters([[112.85, 27.88], [112.851, 27.88]]) > 50, 'polyline');

const ring = parsed.buildings[0].ring;
assert(pointInRing(112.8505, 27.8805, ring), 'inside library');
assert(!pointInRing(112.86, 27.89, ring), 'outside library');

const paired = matchManualPlaces(
    [{ id: 3, name: '图书馆', lng: 112.8502, lat: 27.8802, height: 50, category: '校园建筑' }],
    parsed.buildings
);
assert(paired.matches.length === 1 && paired.matches[0].placeId === 3, 'match manual library');
assert(paired.fresh.length === 0, 'matched building is not inserted again');

assert(!usableOverpassPayload({ elements: [], osm3s: { timestamp_osm_base: '2026-12-09T11:46:06Z' } }), 'empty payload');
assert(!usableOverpassPayload({ elements: [{ type: 'way' }], osm3s: { timestamp_osm_base: '119057' } }), 'stale mirror');
assert(usableOverpassPayload({ elements: [{ type: 'way' }], osm3s: { timestamp_osm_base: '2026-12-09T11:46:06Z' } }), 'usable payload');

const parsedMap = parseOsmMap(`<?xml version="1.0"?>
<osm>
 <node id="1" lat="27.8800000" lon="112.8500000"/>
 <node id="2" lat="27.8801000" lon="112.8500000"/>
 <node id="3" lat="27.8801000" lon="112.8501000"/>
 <node id="4" lat="27.8800000" lon="112.8500000"/>
 <way id="9">
  <nd ref="1"/>
  <nd ref="2"/>
  <nd ref="3"/>
  <nd ref="4"/>
  <tag k="building" v="yes"/>
  <tag k="name" v="第一教学楼"/>
 </way>
</osm>`);
assert(parsedMap.elements.length === 1 && parsedMap.elements[0].tags.name === '第一教学楼', 'parse map xml');
assert(parsedMap.elements[0].geometry.length === 4, 'way geometry');

console.log('osm tests ok');
