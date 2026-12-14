/* BNAA analysis worker: data aggregation and district coverage sampling. */
'use strict';

self.onmessage = function (event) {
  const msg = event.data || {};
  try {
    if (msg.type === 'aggregate') {
      const result = aggregateNetwork(msg.lines || [], msg.typeFilter || '*', msg.stationFitEnabled === true, msg.stationFitDistanceMeters);
      if (msg.stationFitEnabled === true && msg.coverageFitEnabled !== true) {
        const rawResult = aggregateNetwork(msg.lines || [], msg.typeFilter || '*', false, msg.stationFitDistanceMeters);
        result.coverageStations = rawResult.stations;
      } else {
        result.coverageStations = result.stations;
      }
      self.postMessage({ type: 'aggregate-result', requestId: msg.requestId, result });
    } else if (msg.type === 'coverage') {
      const result = calculateDistrictCoverage(msg.payload || {});
      self.postMessage({ type: 'coverage-result', requestId: msg.requestId, result });
    }
  } catch (error) {
    self.postMessage({ type: 'worker-error', requestId: msg.requestId, message: String(error && error.message || error) });
  }
};

function parseFrequency(raw) {
  const text = String(raw == null ? '' : raw).trim();
  if (!text) return { known: false, value: 0, approximate: false, display: '未填写' };
  const match = text.replace(/,/g, '').match(/\d+(?:\.\d+)?/);
  if (!match) return { known: false, value: 0, approximate: false, display: text };
  let value = Math.max(0, Math.floor(Number(match[0])));
  const greaterThan = /大于|超过|多于|高于|余|多班|多次|[>]/.test(text);
  if (greaterThan && !/以上/.test(text) && !/\d+\s*[-—–~～至到]/.test(text)) value += 1;
  const approximate = /约|大约|大概|左右|~|～|至|到|-|—|–|以上|超过|大于|多|余|不足|至少|不少于|不低于|[+≥>]/.test(text);
  return { known: true, value, approximate, display: text };
}

function normalName(value) {
  return String(value || '').toLowerCase().replace(/[\s　,，.。·、()（）\[\]【】_-]/g, '').replace(/公交站$/, '');
}

function distanceMeters(a, b) {
  const lat = (a.lat + b.lat) * Math.PI / 360;
  const dx = (a.lng - b.lng) * 111320 * Math.cos(lat);
  const dy = (a.lat - b.lat) * 110540;
  return Math.sqrt(dx * dx + dy * dy);
}

function simplifyCoords(points, toleranceMeters) {
  if (points.length <= 2) return points;
  const baseLat = points.reduce((sum, p) => sum + p[1], 0) / points.length;
  const sx = 111320 * Math.cos(baseLat * Math.PI / 180);
  const sy = 110540;
  const pts = points.map(p => [p[0] * sx, p[1] * sy]);
  const keep = new Uint8Array(points.length);
  keep[0] = keep[points.length - 1] = 1;
  const stack = [[0, points.length - 1]];
  const tol2 = toleranceMeters * toleranceMeters;
  while (stack.length) {
    const pair = stack.pop();
    const start = pair[0], end = pair[1];
    let maxDist = tol2, index = -1;
    const a = pts[start], b = pts[end];
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const len2 = dx * dx + dy * dy;
    for (let i = start + 1; i < end; i++) {
      const p = pts[i];
      let t = len2 ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2 : 0;
      t = Math.max(0, Math.min(1, t));
      const px = a[0] + t * dx, py = a[1] + t * dy;
      const ex = p[0] - px, ey = p[1] - py;
      const d2 = ex * ex + ey * ey;
      if (d2 > maxDist) { maxDist = d2; index = i; }
    }
    if (index >= 0) {
      keep[index] = 1;
      stack.push([start, index], [index, end]);
    }
  }
  const out = [];
  for (let i = 0; i < points.length; i++) if (keep[i]) out.push(points[i]);
  return out;
}

function classify(value, known) {
  if (!known) return 0; // gray
  if (value <= 10) return 1; // blue
  if (value <= 30) return 2; // green
  return 3; // red, 31+
}

function aggregateNetwork(lines, typeFilter, stationFitEnabled, stationFitDistanceMeters) {
  const filtered = typeFilter === '*' ? lines : lines.filter(line => String(line.serviceType || '常规公交') === typeFilter);
  const fitEnabled = stationFitEnabled === true;
  const fitDistance = Math.max(1, Math.min(5000, Number(stationFitDistanceMeters) || 100));
  let latitudeSum = 0, latitudeCount = 0;
  for (const line of filtered) {
    for (const dir of ['up', 'down']) {
      const nodes = line.lineFile && line.lineFile.route && line.lineFile.route[dir];
      if (Array.isArray(nodes)) for (const n of nodes) {
        const lat = Number(n && n.lat);
        if (Number.isFinite(lat)) { latitudeSum += lat; latitudeCount++; }
      }
    }
  }
  const baseLat = latitudeCount ? latitudeSum / latitudeCount : 35;
  const xScale = 111320 * Math.cos(baseLat * Math.PI / 180);
  const yScale = 110540;
  const bucketSize = fitEnabled ? Math.max(1, fitDistance / Math.SQRT2) : 10;
  const stationBuckets = new Map();
  const stations = [];
  const routePaths = [];
  const hailFeatures = [];
  let waypointCount = 0;
  let validLineCount = 0;

  function bucketKey(x, y) { return Math.floor(x / bucketSize) + ':' + Math.floor(y / bucketSize); }
  function createStation(node, nameKey) {
    const lng = Number(node.lng), lat = Number(node.lat);
    const station = {
      id: 's' + stations.length,
      lng, lat,
      name: String(node.name || '未命名站点'),
      nameKey,
      anchorLng: lng,
      anchorLat: lat,
      sumLng: lng,
      sumLat: lat,
      sourceCount: 1,
      contributorMap: new Map(),
    };
    stations.push(station);
    if (fitEnabled && nameKey) {
      const x = lng * xScale, y = lat * yScale;
      const key = bucketKey(x, y) + ':' + nameKey;
      if (!stationBuckets.has(key)) stationBuckets.set(key, []);
      stationBuckets.get(key).push(station);
    }
    return station;
  }

  function getOrCreateStation(node) {
    const lng = Number(node.lng), lat = Number(node.lat);
    const nameKey = normalName(node.name);
    // With fitting disabled, every original station occurrence remains an independent
    // coverage object, even when another station has exactly the same coordinates.
    if (!fitEnabled || !nameKey) return createStation(node, nameKey);

    const x = lng * xScale, y = lat * yScale;
    const gx = Math.floor(x / bucketSize), gy = Math.floor(y / bucketSize);
    let match = null;
    // A fitted cluster's centroid can drift from the cell in which it was created;
    // checking a 5x5 neighbourhood keeps matching reliable without an O(n²) scan.
    for (let ox = -2; ox <= 2 && !match; ox++) {
      for (let oy = -2; oy <= 2 && !match; oy++) {
        const list = stationBuckets.get((gx + ox) + ':' + (gy + oy) + ':' + nameKey) || [];
        for (const candidate of list) {
          const anchor = { lng: candidate.anchorLng, lat: candidate.anchorLat };
          if (distanceMeters({ lng, lat }, anchor) <= fitDistance) {
            match = candidate;
            break;
          }
        }
      }
    }
    if (!match) return createStation(node, nameKey);
    match.sumLng += lng;
    match.sumLat += lat;
    match.sourceCount++;
    match.lng = match.sumLng / match.sourceCount;
    match.lat = match.sumLat / match.sourceCount;
    return match;
  }

  function addContributor(station, directionKey, line, lineFile, direction, frequency) {
    // Each line direction contributes at most once to a fitted station. This protects
    // against duplicate source nodes in the same route being counted more than once.
    if (station.contributorMap.has(directionKey)) return;
    station.contributorMap.set(directionKey, {
      lineId: String(line.id || directionKey.split(':')[0]),
      lineName: String(lineFile.lineName || '未命名线路'),
      direction: direction === 'up' ? '上行' : '下行',
      serviceType: String(line.serviceType || '常规公交'),
      known: frequency.known,
      value: frequency.value,
      approximate: frequency.approximate,
      display: frequency.display,
    });
  }

  for (let li = 0; li < filtered.length; li++) {
    const line = filtered[li];
    const lineFile = line.lineFile || {};
    const route = lineFile.route || {};
    if ((Array.isArray(route.up) && route.up.length) || (Array.isArray(route.down) && route.down.length)) validLineCount++;
    for (const direction of ['up', 'down']) {
      const nodes = Array.isArray(route[direction]) ? route[direction] : [];
      if (!nodes.length) continue;
      const frequency = parseFrequency(direction === 'up' ? line.upTrips : line.downTrips);
      const directionKey = String(line.id || li) + ':' + direction;
      const coords = [];
      for (const node of nodes) {
        if (node && isFinite(Number(node.lng)) && isFinite(Number(node.lat))) {
          const point = [Number(node.lng), Number(node.lat)];
          if (!coords.length || coords[coords.length - 1][0] !== point[0] || coords[coords.length - 1][1] !== point[1]) coords.push(point);
        }
        if (node && node.type === 'station' && isFinite(Number(node.lng)) && isFinite(Number(node.lat))) {
          const station = getOrCreateStation(node);
          addContributor(station, directionKey, line, lineFile, direction, frequency);
        } else if (node && node.type !== 'station') {
          waypointCount++;
        }
      }
      if (coords.length >= 2) {
        routePaths.push({
          lineId: String(line.id || li),
          lineName: String(lineFile.lineName || '未命名线路'),
          direction: direction === 'up' ? '上行' : '下行',
          color: /^#[0-9a-f]{6}$/i.test(lineFile.lineColor || '') ? lineFile.lineColor : '#287fb3',
          points: simplifyCoords(coords, 8),
          show: line.showLine !== false,
        });
      }
      const segments = line.hailAndRide && Array.isArray(line.hailAndRide[direction]) ? line.hailAndRide[direction] : [];
      for (const segment of segments) {
        let start = Math.max(0, Math.floor(Number(segment.startIndex)));
        let end = Math.min(nodes.length - 1, Math.floor(Number(segment.endIndex)));
        if (!isFinite(start) || !isFinite(end) || start === end || nodes.length < 2) continue;
        if (start > end) { const temp = start; start = end; end = temp; }
        const path = [];
        for (let i = start; i <= end; i++) {
          const n = nodes[i];
          if (n && isFinite(Number(n.lng)) && isFinite(Number(n.lat))) path.push([Number(n.lng), Number(n.lat)]);
        }
        if (path.length >= 2) {
          hailFeatures.push({
            lineId: String(line.id || li),
            lineName: String(lineFile.lineName || '未命名线路'),
            direction: direction === 'up' ? '上行' : '下行',
            points: path,
            class: classify(frequency.value, frequency.known),
            frequency: frequency.display,
            contributor: {
              lineId: String(line.id || li),
              lineName: String(lineFile.lineName || '未命名线路'),
              direction: direction === 'up' ? '上行' : '下行',
              known: frequency.known,
              value: frequency.value,
              approximate: frequency.approximate,
              display: frequency.display,
            },
          });
        }
      }
    }
  }

  function summarizeContributors(contributors) {
    let total = 0, knownCount = 0, unknownCount = 0, approximate = false;
    for (const contributor of contributors) {
      if (contributor.known) {
        total += contributor.value;
        knownCount++;
        approximate = approximate || contributor.approximate;
      } else unknownCount++;
    }
    return {
      class: classify(total, knownCount > 0), total, knownCount, unknownCount,
      partial: unknownCount > 0 && knownCount > 0,
      approximate,
    };
  }

  const stationOutput = stations.map(station => {
    const contributors = Array.from(station.contributorMap.values());
    const summary = summarizeContributors(contributors);
    return {
      id: station.id,
      lng: fitEnabled ? station.sumLng / station.sourceCount : station.lng,
      lat: fitEnabled ? station.sumLat / station.sourceCount : station.lat,
      name: station.name,
      class: summary.class,
      total: summary.total,
      knownCount: summary.knownCount,
      unknownCount: summary.unknownCount,
      partial: summary.partial,
      approximate: summary.approximate,
      sourceCount: station.sourceCount,
      contributors,
      infoGroupKey: (fitEnabled ? station.sumLng / station.sourceCount : station.lng).toFixed(6) + ',' + (fitEnabled ? station.sumLat / station.sourceCount : station.lat).toFixed(6),
    };
  });

  // When station fitting is disabled, circles/statistics stay independent, but an
  // exact-coordinate click can still show all lines serving that location together.
  // Keep the common case (one station at one coordinate) lightweight. Allocate a
  // contributor Map and name Set only when a second raw station shares that exact
  // coordinate and we actually need a grouped information panel.
  const infoGroupMaps = new Map();
  function addInfoGroupStation(group, station) {
    group.names.add(station.name);
    for (const contributor of station.contributors) {
      const contributorKey = contributor.lineId + ':' + contributor.direction;
      if (!group.contributors.has(contributorKey)) group.contributors.set(contributorKey, contributor);
    }
  }
  for (const station of stationOutput) {
    const key = station.infoGroupKey;
    const existing = infoGroupMaps.get(key);
    if (!existing) {
      infoGroupMaps.set(key, { first: station, group: null });
      continue;
    }
    if (!existing.group) {
      existing.group = { contributors: new Map(), names: new Set() };
      addInfoGroupStation(existing.group, existing.first);
    }
    addInfoGroupStation(existing.group, station);
  }
  const infoGroups = {};
  for (const [key, record] of infoGroupMaps) {
    if (!record.group) continue;
    const contributors = Array.from(record.group.contributors.values());
    infoGroups[key] = { ...summarizeContributors(contributors), contributors, names: Array.from(record.group.names) };
  }

  return {
    stations: stationOutput,
    infoGroups,
    stationFitEnabled: fitEnabled,
    stationFitDistanceMeters: fitDistance,
    routePaths,
    hailFeatures,
    waypointCount,
    validLineCount,
    filteredLineCount: filtered.length,
    lineDirectionCount: routePaths.length,
  };
}

function calculateDistrictCoverage(payload) {
  const ringsLngLat = Array.isArray(payload.rings) ? payload.rings : [];
  const radius = Math.max(1, Number(payload.radius) || 500);
  let requestedStep = Math.max(10, Number(payload.gridSize) || 50);
  const stations = Array.isArray(payload.stations) ? payload.stations : [];
  const hails = Array.isArray(payload.hails) ? payload.hails : [];
  if (!ringsLngLat.length) return { error: '没有可用的行政区边界。' };

  let minLng = Infinity, maxLng = -Infinity, minLat = Infinity, maxLat = -Infinity;
  for (const ring of ringsLngLat) for (const p of ring) {
    const lng = Number(p[0]), lat = Number(p[1]);
    if (!Number.isFinite(lng) || !Number.isFinite(lat)) continue;
    minLng = Math.min(minLng, lng); maxLng = Math.max(maxLng, lng);
    minLat = Math.min(minLat, lat); maxLat = Math.max(maxLat, lat);
  }
  if (!Number.isFinite(minLng)) return { error: '行政区边界为空。' };
  const lon0 = (minLng + maxLng) / 2;
  const lat0 = (minLat + maxLat) / 2;
  const xScale = 111320 * Math.cos(lat0 * Math.PI / 180);
  const yScale = 110540;
  const rings = ringsLngLat.map(ring => ring.map(p => [(Number(p[0]) - lon0) * xScale, (Number(p[1]) - lat0) * yScale]));
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const ring of rings) for (const p of ring) {
    minX = Math.min(minX, p[0]); maxX = Math.max(maxX, p[0]);
    minY = Math.min(minY, p[1]); maxY = Math.max(maxY, p[1]);
  }
  const MAX_CELLS = 150000;
  let step = requestedStep;
  while (((maxX - minX) / step + 1) * ((maxY - minY) / step + 1) > MAX_CELLS) step = Math.ceil(step * 1.25 / 5) * 5;

  const classNames = ['unknown', 'blue', 'green', 'red'];
  const bucketSize = Math.max(radius, step, 25);
  const stationBuckets = [new Map(), new Map(), new Map(), new Map()];
  function key(ix, iy) { return ix + ':' + iy; }
  for (const s of stations) {
    const cls = Math.max(0, Math.min(3, Number(s.class) || 0));
    const x = (Number(s.lng) - lon0) * xScale, y = (Number(s.lat) - lat0) * yScale;
    const k = key(Math.floor(x / bucketSize), Math.floor(y / bucketSize));
    if (!stationBuckets[cls].has(k)) stationBuckets[cls].set(k, []);
    stationBuckets[cls].get(k).push([x, y]);
  }

  const hailBuckets = [new Map(), new Map(), new Map(), new Map()];
  const segmentPieces = [[], [], [], []];
  for (const hail of hails) {
    const cls = Math.max(0, Math.min(3, Number(hail.class) || 0));
    const pts = (hail.points || []).map(p => [(Number(p[0]) - lon0) * xScale, (Number(p[1]) - lat0) * yScale]);
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1], b = pts[i];
      const dx = b[0] - a[0], dy = b[1] - a[1];
      const length = Math.sqrt(dx * dx + dy * dy);
      const pieces = Math.max(1, Math.ceil(length / bucketSize));
      for (let n = 0; n < pieces; n++) {
        const t0 = n / pieces, t1 = (n + 1) / pieces;
        const p1 = [a[0] + dx * t0, a[1] + dy * t0];
        const p2 = [a[0] + dx * t1, a[1] + dy * t1];
        const idx = segmentPieces[cls].length;
        segmentPieces[cls].push([p1, p2]);
        const left = Math.floor((Math.min(p1[0], p2[0]) - radius) / bucketSize);
        const right = Math.floor((Math.max(p1[0], p2[0]) + radius) / bucketSize);
        const top = Math.floor((Math.min(p1[1], p2[1]) - radius) / bucketSize);
        const bottom = Math.floor((Math.max(p1[1], p2[1]) + radius) / bucketSize);
        for (let ix = left; ix <= right; ix++) for (let iy = top; iy <= bottom; iy++) {
          const k = key(ix, iy);
          if (!hailBuckets[cls].has(k)) hailBuckets[cls].set(k, []);
          hailBuckets[cls].get(k).push(idx);
        }
      }
    }
  }

  function insideAnyRing(x, y) {
    for (const ring of rings) if (pointInRing(x, y, ring)) return true;
    return false;
  }
  function pointInRing(x, y, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const xi = ring[i][0], yi = ring[i][1], xj = ring[j][0], yj = ring[j][1];
      const intersect = ((yi > y) !== (yj > y)) && (x < (xj - xi) * (y - yi) / ((yj - yi) || 1e-20) + xi);
      if (intersect) inside = !inside;
    }
    return inside;
  }
  function pointSegmentDistanceSq(px, py, a, b) {
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const len2 = dx * dx + dy * dy;
    let t = len2 ? ((px - a[0]) * dx + (py - a[1]) * dy) / len2 : 0;
    t = Math.max(0, Math.min(1, t));
    const ex = px - (a[0] + t * dx), ey = py - (a[1] + t * dy);
    return ex * ex + ey * ey;
  }

  const r2 = radius * radius;
  const counts = [0, 0, 0, 0];
  let insideCount = 0;
  let sampled = 0;
  for (let y = minY + step / 2; y <= maxY; y += step) {
    for (let x = minX + step / 2; x <= maxX; x += step) {
      if (!insideAnyRing(x, y)) continue;
      insideCount++;
      sampled++;
      let best = -1;
      const ix = Math.floor(x / bucketSize), iy = Math.floor(y / bucketSize);
      const currentKey = key(ix, iy);
      for (let cls = 0; cls <= 3; cls++) {
        for (let ox = -1; ox <= 1 && best < 3; ox++) for (let oy = -1; oy <= 1 && best < 3; oy++) {
          const candidateList = stationBuckets[cls].get(key(ix + ox, iy + oy)) || [];
          for (const p of candidateList) {
            const dx = p[0] - x, dy = p[1] - y;
            if (dx * dx + dy * dy <= r2) { if (cls > best) best = cls; if (best === 3) break; }
          }
        }
        if (best < 3) {
          const pieces = hailBuckets[cls].get(currentKey) || [];
          for (const index of pieces) {
            const segment = segmentPieces[cls][index];
            if (pointSegmentDistanceSq(x, y, segment[0], segment[1]) <= r2) { if (cls > best) best = cls; if (best === 3) break; }
          }
        }
        if (best === 3) break;
      }
      if (best >= 0) counts[best]++;
    }
  }
  const cellArea = step * step;
  const areas = counts.map(n => n * cellArea);
  const coveredCells = counts.reduce((a, b) => a + b, 0);
  const totalArea = insideCount * cellArea;
  const coveredArea = coveredCells * cellArea;
  return {
    radius,
    requestedGridSize: requestedStep,
    actualGridSize: step,
    insideCells: insideCount,
    coveredCells,
    totalArea,
    coveredArea,
    coveragePercent: totalArea ? coveredArea / totalArea * 100 : 0,
    classAreas: { unknown: areas[0], blue: areas[1], green: areas[2], red: areas[3] },
    classPercents: {
      unknown: totalArea ? areas[0] / totalArea * 100 : 0,
      blue: totalArea ? areas[1] / totalArea * 100 : 0,
      green: totalArea ? areas[2] / totalArea * 100 : 0,
      red: totalArea ? areas[3] / totalArea * 100 : 0,
    },
    sampledCells: sampled,
  };
}
