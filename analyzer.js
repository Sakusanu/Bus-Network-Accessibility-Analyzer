'use strict';

(() => {
  const $ = id => document.getElementById(id);
  const COLORS = { 0: '#858b94', 1: '#3185c5', 2: '#269c69', 3: '#d94b48' };
  const OPACITY = 0.29;
  const PAGE_SIZE = 25;
  let lines = [];
  let lineFingerprints = new Set();
  let analysis = null;
  let map = null;
  let AMapRef = null;
  let satelliteLayer = null;
  let isSatelliteMap = false;
  let defaultMapLabelZIndex = null;
  let mapClickTimer = null;
  let mapInteractionElement = null;
  let mapNativeClickHandler = null;
  let mapNativeDoubleClickHandler = null;
  let mapQueryActive = false;
  let mapQueryPoint = null;
  let queryPointMarker = null;
  let nearestStationMarker = null;
  let nearestStationLine = null;
  let worker = null;
  let requestCounter = 0;
  let pendingAggregate = null;
  let pendingCoverage = null;
  let currentRadius = 500;
  let serviceFilter = '*';
  let linePage = 0;
  let district = null;
  let districtPolygons = [];
  let selectedStationMarker = null;
  let selectedStationId = null;
  let activeHailEditor = null;
  let hasAutoFittedNetwork = false;
  let renderPending = false;
  let coverageTimer = null;
  let mapCredentials = { key: '', securityCode: '' };
  let amapLoaderPromise = null;
  let mapLoadGeneration = 0;
  let canvasDpr = 1;
  const coverageMask = document.createElement('canvas');
  const overlapColorCanvas = document.createElement('canvas');

  const routeCanvas = $('routeCanvas');
  const coverageCanvas = $('coverageCanvas');
  const pointCanvas = $('pointCanvas');
  const districtHighlightCanvas = $('districtHighlightCanvas');

  function safeParse(text) { return JSON.parse(text.replace(/^\uFEFF/, '')); }
  function escapeHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function formatNumber(value) {
    return new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 }).format(Number(value) || 0);
  }
  function areaText(squareMeters) {
    const km2 = Number(squareMeters || 0) / 1000000;
    return km2 >= 100 ? km2.toFixed(1) + ' km²' : km2.toFixed(2) + ' km²';
  }
  function showToast(title, message, isError = false) {
    const id = 'toast-' + Date.now() + '-' + Math.floor(Math.random() * 1000);
    const html = `<div id="${id}" class="toast align-items-center text-bg-${isError ? 'danger' : 'dark'} border-0" role="alert"><div class="d-flex"><div class="toast-body"><b>${escapeHtml(title)}</b><br>${escapeHtml(message)}</div><button type="button" class="btn-close btn-close-white me-2 m-auto" data-bs-dismiss="toast"></button></div></div>`;
    $('toastContainer').insertAdjacentHTML('beforeend', html);
    const element = $(id);
    const toast = new bootstrap.Toast(element, { delay: 3800 });
    toast.show();
    element.addEventListener('hidden.bs.toast', () => element.remove());
  }
  function setBusy(visible, text) {
    $('mapLoading').hidden = !visible;
    if (text) $('mapLoading').querySelector('span').textContent = text;
  }
  function setMapStatus(text) { $('mapStatus').textContent = text; }

  function readStoredCredentials() {
    try {
      const saved = JSON.parse(localStorage.getItem('bnaa.mapCredentials') || '{}');
      if (saved.key) return { key: saved.key, securityCode: saved.securityCode || '' };
    } catch (_) {}
    // Reuse compatible map settings previously stored in this browser.
    try {
      const settings = JSON.parse(localStorage.getItem('settings') || '{}');
      let key = settings.general && settings.general.apiKey ? settings.general.apiKey.current || '' : '';
      let securityCode = settings.general && settings.general.securityKey ? settings.general.securityKey.current || '' : '';
      if (!key && settings.general && settings.general.customizeKey && settings.general.customizeKey.current) {
        const parts = String(settings.general.customizeKey.current).split(' ');
        key = parts[0] || '';
        securityCode = securityCode || parts[1] || '';
      }
      return { key, securityCode };
    } catch (_) { return { key: '', securityCode: '' }; }
  }

  function initWorker() {
    if (!('Worker' in window)) {
      showToast('性能提示', '当前浏览器不支持 Web Worker，无法启用后台空间计算。请使用新版 Chrome、Edge 或 Firefox。', true);
      return;
    }
    try {
      worker = new Worker('analysis-worker.js');
      worker.onmessage = onWorkerMessage;
      worker.onerror = event => {
        setBusy(false);
        showToast('后台计算异常', event.message || '请检查工程数据后重试。', true);
      };
    } catch (error) {
      showToast('后台计算器启动失败', String(error.message || error), true);
    }
  }

  function onWorkerMessage(event) {
    const msg = event.data || {};
    if (msg.type === 'worker-error') {
      setBusy(false);
      showToast('空间计算失败', msg.message || '未知错误', true);
      return;
    }
    if (msg.type === 'aggregate-result' && pendingAggregate === msg.requestId) {
      pendingAggregate = null;
      analysis = msg.result;
      setBusy(false);
      updateSummary();
      fitNetworkOnce();
      drawAll();
      scheduleCoverageAnalysis();
      return;
    }
    if (msg.type === 'coverage-result' && pendingCoverage === msg.requestId) {
      pendingCoverage = null;
      renderDistrictStats(msg.result);
    }
  }

  function requestAggregate() {
    if (!worker) return;
    const requestId = ++requestCounter;
    pendingAggregate = requestId;
    const serializable = lines.filter(line => line.showLine !== false).map(line => ({
      id: line.id,
      lineFile: line.lineFile,
      serviceType: String(line.serviceType || '常规公交').trim(),
      upTrips: line.upTrips,
      downTrips: line.downTrips,
      hailAndRide: line.hailAndRide,
      showLine: line.showLine
    }));
    setBusy(true, '正在合并站点并统计线路服务…');
    $('dataState').textContent = '正在计算';
    worker.postMessage({
      type: 'aggregate', requestId, lines: serializable, typeFilter: serviceFilter,
      stationFitEnabled: $('fitStations').checked,
      stationFitDistanceMeters: Number($('stationFitDistance').value) || 100,
      coverageFitEnabled: $('fitCoverageStations').checked && $('fitStations').checked
    });
  }

  function countWaypoints() {
    let count = 0;
    for (const line of lines) {
      for (const dir of ['up', 'down']) {
        const nodes = line.lineFile.route && line.lineFile.route[dir] || [];
        count += nodes.filter(node => node && node.type !== 'station').length;
      }
    }
    return count;
  }

  function updateSummary() {
    $('lineCount').textContent = formatNumber(lines.length);
    $('stationCount').textContent = formatNumber(analysis ? analysis.stations.length : 0);
    $('waypointCount').textContent = formatNumber(countWaypoints());
    $('dataState').textContent = lines.length ? '数据已就绪' : '等待导入';
    $('linePageLabel').textContent = lines.length + ' 条线路';
    $('clearLinesBtn').disabled = lines.length === 0;
    setMapStatus(`${lines.length} 条线路 · ${analysis ? analysis.stations.length : 0} 个分析站点`);
    updateServiceTypeFilter();
  }

  function normalizeLine(lineFile, extras = {}) {
    if (!lineFile || typeof lineFile !== 'object' || !lineFile.route) throw new Error('文件不包含有效的线路 route 数据。');
    const metadata = extras && typeof extras === 'object' ? extras : {};
    const cleanFile = JSON.parse(JSON.stringify(lineFile));
    delete cleanFile._bnaa;
    delete cleanFile.bnaa;
    cleanFile.route = cleanFile.route || { up: [], down: [] };
    cleanFile.route.up = Array.isArray(cleanFile.route.up) ? cleanFile.route.up : [];
    cleanFile.route.down = Array.isArray(cleanFile.route.down) ? cleanFile.route.down : [];
    for (const dir of ['up', 'down']) {
      cleanFile.route[dir] = cleanFile.route[dir].filter(node => node && Number.isFinite(Number(node.lng)) && Number.isFinite(Number(node.lat))).map(node => ({
        ...node,
        lng: Number(node.lng),
        lat: Number(node.lat),
        type: node.type === 'station' ? 'station' : 'waypoint'
      }));
    }
    return {
      id: metadata.id || ('line-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8)),
      lineFile: cleanFile,
      serviceType: String(metadata.serviceType || '常规公交').trim(),
      upTrips: metadata.upTrips == null ? '' : String(metadata.upTrips),
      downTrips: metadata.downTrips == null ? '' : String(metadata.downTrips),
      hailAndRide: {
        up: Array.isArray(metadata.hailAndRide && metadata.hailAndRide.up) ? metadata.hailAndRide.up.map(x => ({ startIndex: Number(x.startIndex), endIndex: Number(x.endIndex) })) : [],
        down: Array.isArray(metadata.hailAndRide && metadata.hailAndRide.down) ? metadata.hailAndRide.down.map(x => ({ startIndex: Number(x.startIndex), endIndex: Number(x.endIndex) })) : []
      },
      showLine: metadata.showLine !== false,
      expanded: false,
      editorDirection: 'up'
    };
  }

  function lineFingerprint(line) {
    const file = line.lineFile;
    let hashA = 2166136261, hashB = 2246822519, nodeCount = 0;
    const mix = text => {
      for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        hashA = Math.imul(hashA ^ code, 16777619);
        hashB = Math.imul(hashB + code, 3266489917);
      }
    };
    mix(String(file.lineName || '') + '|');
    for (const direction of ['up', 'down']) {
      mix(direction + ':');
      for (const node of file.route[direction] || []) {
        mix(`${Number(node.lng).toFixed(6)},${Number(node.lat).toFixed(6)},${node.type || ''},${String(node.name || '')};`);
        nodeCount++;
      }
    }
    return `${hashA >>> 0}:${hashB >>> 0}:${nodeCount}`;
  }

  function addLine(line) {
    const fingerprint = lineFingerprint(line);
    if (lineFingerprints.has(fingerprint)) return false;
    if (lines.some(existing => existing.id === line.id)) {
      const base = String(line.id || 'line'); let suffix = 2;
      while (lines.some(existing => existing.id === base + '-import' + suffix)) suffix++;
      line.id = base + '-import' + suffix;
    }
    lineFingerprints.add(fingerprint);
    lines.push(line);
    return true;
  }

  async function handleLineFiles(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    let added = 0, skipped = 0, failures = [];
    for (const file of files) {
      try {
        const parsed = safeParse(await file.text());
        if (parsed && parsed.format === 'BNAA') {
          if (files.length > 1) throw new Error('完整分析工程请单独使用“打开工程”导入。');
          const result = restoreProject(parsed);
          $('projectName').textContent = '合并工程 · ' + file.name.replace(/\.[^.]+$/, '');
          showToast('工程已合并', `新增 ${result.added} 条线路，跳过重复线路 ${result.skipped} 条；原有线路已保留。`);
          return;
        }
        if (parsed.bnaaSettings) restoreBnaaSettings(parsed.bnaaSettings);
        const candidates = Array.isArray(parsed.lines) ? parsed.lines : [parsed];
        for (const rawLine of candidates) {
          const metadata = rawLine && (rawLine._bnaa || rawLine.bnaa) || {};
          const line = normalizeLine(rawLine, metadata);
          if (addLine(line)) added++; else skipped++;
        }
      } catch (error) {
        failures.push(`${file.name}: ${error.message || error}`);
      }
    }
    $('projectName').textContent = files.length === 1 ? files[0].name.replace(/\.[^.]+$/, '') : '未命名工程';
    recalculate();
    if (failures.length) showToast('部分文件未能导入', failures.slice(0, 2).join('；'), true);
    showToast('导入完成', `新增 ${added} 条线路，跳过重复线路 ${skipped} 条${failures.length ? `，失败 ${failures.length} 个文件` : ''}。`);
  }

  async function openProject(file) {
    if (!file) return;
    try {
      const parsed = safeParse(await file.text());
      if (parsed.format !== 'BNAA' || !Array.isArray(parsed.lines)) throw new Error('这不是 BNAA 分析工程文件。');
      const result = restoreProject(parsed);
      $('projectName').textContent = '合并工程 · ' + file.name.replace(/\.[^.]+$/, '');
      showToast('工程已合并', `新增 ${result.added} 条线路，跳过重复线路 ${result.skipped} 条；原有线路及当前分析设置均已保留。`);
    } catch (error) {
      showToast('工程打开失败', String(error.message || error), true);
    }
  }

  function restoreBnaaSettings(settings) {
    const config = settings && typeof settings === 'object' ? settings : {};
    $('fitStations').checked = config.stationFitEnabled === true;
    $('stationFitDistance').value = String(Math.max(1, Math.min(5000, Number(config.stationFitDistanceMeters) || 100)));
    $('stationFitDistance').disabled = !$('fitStations').checked;
    $('fitCoverageStations').checked = config.stationFitEnabled === true && config.coverageFitEnabled === true;
    $('fitCoverageStations').disabled = !$('fitStations').checked;
    $('enableStationInfo').checked = config.stationInfoEnabled !== false;
    $('enableMapPointTools').checked = config.mapPointToolsEnabled !== false;
    if (config.radiusMeters) {
      currentRadius = Math.max(1, Math.min(10000, Number(config.radiusMeters) || 500));
      $('radiusInput').value = String(currentRadius);
    }
    if (config.gridSize) $('gridSizeInput').value = String(Number(config.gridSize) || 50);
    if (config.showCoverage !== undefined) $('showCoverage').checked = config.showCoverage !== false;
    if (config.showLines !== undefined) $('showLines').checked = config.showLines !== false;
    if (config.showStations !== undefined) $('showStations').checked = config.showStations !== false;
    if (config.showDistrict !== undefined) $('showDistrict').checked = config.showDistrict !== false;
    $('lowDensityOverlap').checked = config.lowDensityOverlap === true;
    activeHailEditor = null;
  }

  function currentBnaaSettings() {
    return {
      stationFitEnabled: $('fitStations').checked,
      stationFitDistanceMeters: Number($('stationFitDistance').value) || 100,
      coverageFitEnabled: $('fitCoverageStations').checked && $('fitStations').checked,
      stationInfoEnabled: $('enableStationInfo').checked,
      mapPointToolsEnabled: $('enableMapPointTools').checked,
      showCoverage: $('showCoverage').checked,
      showLines: $('showLines').checked,
      showStations: $('showStations').checked,
      showDistrict: $('showDistrict').checked,
      lowDensityOverlap: $('lowDensityOverlap').checked
    };
  }

  function restoreProject(project) {
    // Opening a BNAA project is an additive import: existing map content and
    // current analysis settings are retained. Fingerprints prevent duplicates.
    let added = 0, skipped = 0;
    for (const saved of project.lines || []) {
      try {
        const line = normalizeLine(saved.lineFile || saved, saved);
        if (addLine(line)) added++; else skipped++;
      } catch (error) { console.warn('[BNAA] 跳过无效线路：', error); }
    }
    activeHailEditor = null;
    recalculate();
    return { added, skipped };
  }

  function exportProject() {
    if (!lines.length) return showToast('无法导出', '请先导入公交线路。', true);
    const project = {
      format: 'BNAA',
      version: 2,
      coordinateSystem: 'GCJ-02',
      exportedAt: new Date().toISOString(),
      lines: lines.map(line => ({
        id: line.id,
        lineFile: line.lineFile,
        serviceType: String(line.serviceType || '常规公交').trim(),
        upTrips: line.upTrips,
        downTrips: line.downTrips,
        hailAndRide: line.hailAndRide,
        showLine: line.showLine
      })),
      analysis: {
        radiusMeters: currentRadius,
        gridSize: Number($('gridSizeInput').value) || 50,
        ...currentBnaaSettings()
      },
      district: district ? { name: district.name, adcode: district.adcode || '', rings: district.rings } : null
    };
    downloadFile('BNAA完整分析工程.json', JSON.stringify(project, null, 2), 'application/json', 'json');
  }

  function exportCompatibleNetwork() {
    if (!lines.length) return showToast('无法导出', '请先导入公交线路。', true);
    // Preserve the source line-file fields and attach BNAA-specific metadata.
    // The analyzer reads this extension when the network JSON is imported again.
    const outputLines = lines.map(line => ({
      ...JSON.parse(JSON.stringify(line.lineFile)),
      _bnaa: {
        id: line.id,
        serviceType: line.serviceType,
        upTrips: line.upTrips,
        downTrips: line.downTrips,
        hailAndRide: line.hailAndRide,
        showLine: line.showLine
      }
    }));
    const output = {
      lines: outputLines,
      bnaaSettings: { ...currentBnaaSettings(), radiusMeters: currentRadius, gridSize: Number($('gridSizeInput').value) || 50 },
      bnaaFormat: 'BNAA-line-metadata-v1'
    };
    downloadFile('BNAA线网数据-保留班次及招手即停配置.json', JSON.stringify(output, null, 2), 'application/json', 'json');
  }

  function exportGeoJSON() {
    if (!analysis || !analysis.stations.length) return showToast('无法导出', '请先导入并计算线路。', true);
    const features = analysis.stations.map(station => ({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [station.lng, station.lat] },
      properties: {
        stationId: station.id,
        name: station.name,
        class: ['unknown', 'blue', 'green', 'red'][station.class],
        dailyTripsMinimum: station.total,
        knownDirections: station.knownCount,
        unknownDirections: station.unknownCount,
        partialData: station.partial,
        approximate: station.approximate,
        sourceCount: station.sourceCount,
        lines: station.contributors.map(item => ({
          lineId: item.lineId,
          lineName: item.lineName,
          direction: item.direction,
          serviceType: item.serviceType,
          dailyTrips: item.known ? item.display : null,
          approximate: item.approximate,
          known: item.known
        }))
      }
    }));
    downloadFile('公交站点网络.geojson', JSON.stringify({ type: 'FeatureCollection', name: 'BNAA stations', coordinateSystem: 'GCJ-02', features }, null, 2), 'application/geo+json', 'geojson');
  }

  async function downloadFile(filename, content, mimeType, extension) {
    try {
      const blob = new Blob([content], { type: (mimeType || 'application/octet-stream') + ';charset=utf-8' });
      // Modern Edge/Chrome: invoke the native save dialog directly from the user's click.
      if (typeof window.showSaveFilePicker === 'function') {
        try {
          const pickerTypes = extension === 'geojson'
            ? [{ description: 'GeoJSON 文件', accept: { 'application/geo+json': ['.geojson'] } }]
            : [{ description: 'JSON 文件', accept: { 'application/json': ['.json'] } }];
          const handle = await window.showSaveFilePicker({ suggestedName: filename, types: pickerTypes });
          const writable = await handle.createWritable();
          await writable.write(blob);
          await writable.close();
          showToast('导出完成', `${filename} 已保存。`);
          return true;
        } catch (error) {
          if (error && error.name === 'AbortError') return false;
          console.warn('[BNAA] 原生保存对话框不可用，改用浏览器下载：', error);
        }
      }

      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = filename;
      anchor.rel = 'noopener';
      anchor.style.position = 'fixed';
      anchor.style.left = '-10000px';
      anchor.style.top = '0';
      document.body.appendChild(anchor);
      anchor.click();
      window.setTimeout(() => anchor.remove(), 1500);
      // Keep the blob URL alive long enough for browsers to begin the download.
      window.setTimeout(() => URL.revokeObjectURL(url), 60000);
      showToast('已发起导出', `已生成 ${filename}，请检查浏览器下载记录。`);
      return true;
    } catch (error) {
      console.error('[BNAA] 文件导出失败：', error);
      showToast('导出失败', String(error && error.message || error), true);
      return false;
    }
  }

  function recalculate() {
    updateServiceTypeFilter();
    renderLineList();
    updateSummary();
    if (worker) requestAggregate();
  }

  function updateServiceTypeFilter() {
    const select = $('serviceTypeFilter');
    const previous = serviceFilter;
    const types = Array.from(new Set(lines.map(line => (line.serviceType || '常规公交').trim()).filter(Boolean))).sort();
    select.innerHTML = '<option value="*">全部类别</option>' + types.map(type => `<option value="${escapeHtml(type)}">${escapeHtml(type)}</option>`).join('');
    if (previous === '*' || types.includes(previous)) select.value = previous;
    else { serviceFilter = '*'; select.value = '*'; }
  }

  function formatNode(node, index) {
    const type = node && node.type === 'station' ? '站' : '途';
    return `${index + 1}. ${node && node.name ? node.name : (type === '站' ? '未命名站点' : '途经点')} [${type}]`;
  }

  function renderLineList() {
    const query = $('lineSearch').value.trim().toLowerCase();
    const filtered = lines.map((line, index) => ({ line, index })).filter(item => {
      const name = String(item.line.lineFile.lineName || '').toLowerCase();
      const company = String(item.line.lineFile.company || '').toLowerCase();
      return !query || name.includes(query) || company.includes(query);
    });
    const maxPage = Math.max(0, Math.ceil(filtered.length / PAGE_SIZE) - 1);
    linePage = Math.max(0, Math.min(linePage, maxPage));
    const pageItems = filtered.slice(linePage * PAGE_SIZE, (linePage + 1) * PAGE_SIZE);
    $('linePageInfo').textContent = filtered.length ? `${linePage + 1} / ${maxPage + 1}` : '0 / 0';
    $('prevLinePage').disabled = linePage <= 0;
    $('nextLinePage').disabled = linePage >= maxPage;
    $('linePageLabel').textContent = `${filtered.length} 条匹配线路`;
    if (!pageItems.length) {
      $('lineList').innerHTML = '<div class="empty-note">没有匹配线路。请导入 .bll 文件或兼容线网 JSON。</div>';
      return;
    }
    $('lineList').innerHTML = pageItems.map(({ line, index }) => {
      const upCount = (line.lineFile.route.up || []).length;
      const downCount = (line.lineFile.route.down || []).length;
      const details = line.expanded ? renderLineDetails(line) : '';
      return `<article class="line-card" data-line-id="${escapeHtml(line.id)}">
        <div class="line-card-top"><div style="min-width:0;flex:1"><div class="line-card-title" title="${escapeHtml(line.lineFile.lineName || '未命名线路')}">${escapeHtml(line.lineFile.lineName || '未命名线路')}</div><div class="line-card-company">${escapeHtml(line.lineFile.company || '未填写运营公司')} · 上行 ${upCount} 节点 / 下行 ${downCount} 节点</div></div><button class="btn btn-sm btn-outline-danger" data-action="remove" title="删除线路">×</button></div>
        <div class="line-card-fields">
          <div><label>公交类别</label><input class="form-control form-control-sm" data-field="serviceType" value="${escapeHtml(line.serviceType)}"></div>
          <div><label>上行班次/日</label><input class="form-control form-control-sm" data-field="upTrips" value="${escapeHtml(line.upTrips)}" placeholder="如 约35"></div>
          <div><label>下行班次/日</label><input class="form-control form-control-sm" data-field="downTrips" value="${escapeHtml(line.downTrips)}" placeholder="如 30-40"></div>
        </div>
        <div class="line-card-bottom"><label class="form-check"><input class="form-check-input" type="checkbox" data-field="showLine" ${line.showLine ? 'checked' : ''}>显示线路</label><span class="status-chip">招手即停 ${line.hailAndRide.up.length + line.hailAndRide.down.length} 段</span><button class="btn btn-outline-primary" data-action="toggle-details">${line.expanded ? '收起区间' : '设置招手即停区间'}</button></div>
        ${details}
      </article>`;
    }).join('');
  }

  function renderLineDetails(line) {
    const direction = line.editorDirection || 'up';
    const route = line.lineFile.route[direction] || [];
    const segmentList = line.hailAndRide[direction] || [];
    const directionOptions = `<option value="up" ${direction === 'up' ? 'selected' : ''}>上行</option><option value="down" ${direction === 'down' ? 'selected' : ''}>下行</option>`;
    const active = activeHailEditor && activeHailEditor.lineId === line.id && activeHailEditor.direction === direction ? activeHailEditor : null;
    const startValue = active ? active.startIndex : 0;
    const endValue = active ? active.endIndex : Math.max(0, route.length - 1);
    const nodeOptions = route.map((node, index) => {
      const selected = index === startValue ? ' selected' : '';
      return `<option value="${index}"${selected}>${escapeHtml(formatNode(node, index))}</option>`;
    }).join('');
    const endOptions = route.map((node, index) => {
      const selected = index === endValue ? ' selected' : '';
      return `<option value="${index}"${selected}>${escapeHtml(formatNode(node, index))}</option>`;
    }).join('');
    const segmentRows = segmentList.map((segment, index) => `<div class="segment-row"><span>${escapeHtml(formatNode(route[segment.startIndex] || {}, segment.startIndex))} → ${escapeHtml(formatNode(route[segment.endIndex] || {}, segment.endIndex))}</span><button class="btn btn-outline-danger btn-sm" data-action="remove-hail" data-segment-index="${index}">删除</button></div>`).join('');
    return `<div class="line-details">
      <div class="hint hail-editor-hint">${active ? '地图上已临时标出本方向全部节点；起点以绿色标记，终点以橙色标记。选择节点时地图标记会同步更新。添加区间或切换线路后恢复普通显示。' : '当前地图已恢复普通显示。选择区间起点或终点时，将重新突出显示本方向的站点与途经点。'}</div>
      <div class="segment-editor-grid">
        <div class="wide"><label>设置方向</label><select class="form-select form-select-sm" data-field="editorDirection">${directionOptions}</select></div>
        <div><label>区间起点</label><select class="form-select form-select-sm" data-field="hailStart">${nodeOptions}</select></div>
        <div><label>区间终点</label><select class="form-select form-select-sm" data-field="hailEnd">${endOptions}</select></div>
        <div class="wide"><button class="btn btn-sm btn-outline-primary w-100" data-action="add-hail" ${route.length < 2 ? 'disabled' : ''}>添加招手即停区间</button></div>
      </div>
      <div class="mt-2"><label>已标记区间（${direction === 'up' ? '上行' : '下行'}）</label>${segmentRows || '<div class="empty-note">尚未设置招手即停区间。</div>'}</div>
    </div>`;
  }

  function lineFromCard(target) {
    const card = target.closest('.line-card');
    if (!card) return null;
    return { card, line: lines.find(item => item.id === card.dataset.lineId) };
  }

  function setupLineListEvents() {
    $('lineList').addEventListener('change', event => {
      const found = lineFromCard(event.target);
      if (!found || !found.line) return;
      const { line } = found;
      const field = event.target.dataset.field;
      if (field === 'serviceType' || field === 'upTrips' || field === 'downTrips') {
        line[field] = field === 'serviceType' ? event.target.value.trim() : event.target.value;
        if (field === 'serviceType') updateServiceTypeFilter();
        if (worker) requestAggregate();
      } else if (field === 'showLine') {
        line.showLine = event.target.checked;
        recalculate();
      } else if (field === 'editorDirection') {
        line.editorDirection = event.target.value;
        const route = line.lineFile.route[event.target.value] || [];
        activeHailEditor = {
          lineId: line.id,
          direction: event.target.value,
          startIndex: 0,
          endIndex: Math.max(0, route.length - 1)
        };
        renderLineList();
        focusLineOnMap(line, event.target.value);
        drawAll();
      } else if (field === 'hailStart' || field === 'hailEnd') {
        if (!activeHailEditor || activeHailEditor.lineId !== line.id) {
          const direction = line.editorDirection || 'up';
          const route = line.lineFile.route[direction] || [];
          activeHailEditor = { lineId: line.id, direction, startIndex: 0, endIndex: Math.max(0, route.length - 1) };
        }
        activeHailEditor[field === 'hailStart' ? 'startIndex' : 'endIndex'] = Number(event.target.value);
        drawAll();
      }
    });
    $('lineList').addEventListener('click', event => {
      const button = event.target.closest('[data-action]');
      if (!button) return;
      const found = lineFromCard(button);
      if (!found || !found.line) return;
      const { line, card } = found;
      const action = button.dataset.action;
      if (action === 'remove') {
        if (activeHailEditor && activeHailEditor.lineId === line.id) activeHailEditor = null;
        lines = lines.filter(item => item.id !== line.id);
        lineFingerprints = new Set(lines.map(lineFingerprint));
        recalculate();
      } else if (action === 'toggle-details') {
        line.expanded = !line.expanded;
        if (line.expanded) {
          const direction = line.editorDirection || 'up';
          const route = line.lineFile.route[direction] || [];
          activeHailEditor = { lineId: line.id, direction, startIndex: 0, endIndex: Math.max(0, route.length - 1) };
        } else if (activeHailEditor && activeHailEditor.lineId === line.id) {
          activeHailEditor = null;
        }
        renderLineList();
        if (line.expanded) focusLineOnMap(line, line.editorDirection || 'up');
        drawAll();
      } else if (action === 'add-hail') {
        const direction = line.editorDirection || 'up';
        const start = Number(card.querySelector('[data-field="hailStart"]').value);
        const end = Number(card.querySelector('[data-field="hailEnd"]').value);
        if (!Number.isInteger(start) || !Number.isInteger(end) || start === end) return showToast('区间设置无效', '起点与终点必须是不同节点。', true);
        line.hailAndRide[direction].push({ startIndex: Math.min(start, end), endIndex: Math.max(start, end) });
        activeHailEditor = null;
        recalculate();
        drawAll();
        showToast('招手即停区间已设置', `${line.lineFile.lineName || '线路'} · ${direction === 'up' ? '上行' : '下行'}，节点 ${Math.min(start, end) + 1} 至 ${Math.max(start, end) + 1}。`);
      } else if (action === 'remove-hail') {
        const direction = line.editorDirection || 'up';
        line.hailAndRide[direction].splice(Number(button.dataset.segmentIndex), 1);
        activeHailEditor = null;
        recalculate();
        drawAll();
      }
    });
  }

  function resizeCanvases() {
    const area = document.querySelector('.map-area');
    const width = Math.max(1, area.clientWidth), height = Math.max(1, area.clientHeight);
    canvasDpr = Math.min(1.5, window.devicePixelRatio || 1);
    for (const canvas of [routeCanvas, coverageCanvas, pointCanvas, districtHighlightCanvas]) {
      canvas.width = Math.round(width * canvasDpr);
      canvas.height = Math.round(height * canvasDpr);
      canvas.style.width = width + 'px';
      canvas.style.height = height + 'px';
      const ctx = canvas.getContext('2d');
      ctx.setTransform(canvasDpr, 0, 0, canvasDpr, 0, 0);
      ctx.clearRect(0, 0, width, height);
    }
    coverageMask.width = Math.round(width * canvasDpr);
    coverageMask.height = Math.round(height * canvasDpr);
    overlapColorCanvas.width = coverageMask.width;
    overlapColorCanvas.height = coverageMask.height;
    const maskContext = coverageMask.getContext('2d');
    maskContext.setTransform(canvasDpr, 0, 0, canvasDpr, 0, 0);
    maskContext.clearRect(0, 0, width, height);
    drawAll();
  }

  function scheduleRender() {
    if (renderPending) return;
    renderPending = true;
    requestAnimationFrame(() => { renderPending = false; drawAll(); });
  }

  function pixel(lng, lat) {
    if (!map || !AMapRef) return null;
    try {
      const point = map.lngLatToContainer(new AMapRef.LngLat(Number(lng), Number(lat)));
      return { x: point.getX ? point.getX() : point.x, y: point.getY ? point.getY() : point.y };
    } catch (_) { return null; }
  }

  function radiusPixels(lat) {
    if (!map) return 0;
    const zoom = map.getZoom();
    const cos = Math.max(0.15, Math.cos(Number(lat) * Math.PI / 180));
    return currentRadius * 256 * Math.pow(2, zoom) / (40075016.686 * cos);
  }

  function drawAll() {
    if (!map) return;
    if (analysis) {
      drawRouteLayer();
      drawCoverageLayer();
      drawPointLayer();
    } else {
      // District emphasis must also work before any bus data has been imported.
      for (const canvas of [routeCanvas, coverageCanvas, pointCanvas]) {
        const ctx = canvas.getContext('2d');
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, canvas.width, canvas.height);
      }
    }
    drawDistrictHighlightLayer();
  }

  // Darken the map outside the searched administrative area. This is a visual
  // focus layer only: it does not alter any station/coverage geometry or statistics.
  // The mask is rendered as one continuous path on a dedicated canvas, not as tiles
  // or a screen-space grid. The selected area is cut out of the dark overlay.
  function drawDistrictHighlightLayer() {
    if (!districtHighlightCanvas) return;
    const ctx = districtHighlightCanvas.getContext('2d');
    const width = districtHighlightCanvas.width / canvasDpr;
    const height = districtHighlightCanvas.height / canvasDpr;
    ctx.setTransform(canvasDpr, 0, 0, canvasDpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    if (!district || !$('showDistrict').checked || !map) return;

    const projectedRings = [];
    for (const ring of district.rings || []) {
      const points = [];
      for (const coordinate of ring || []) {
        const p = pixel(coordinate[0], coordinate[1]);
        if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) points.push(p);
      }
      if (points.length >= 3) projectedRings.push(points);
    }
    if (!projectedRings.length) return;

    ctx.save();
    // Outside the searched area: moderate darkening so the basemap remains legible.
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1;
    ctx.fillStyle = 'rgba(12, 20, 31, 0.36)';
    ctx.fillRect(0, 0, width, height);

    // Remove the dark mask from each returned boundary ring. AMap DistrictSearch
    // supplies separate rings for multi-part districts (e.g. islands).
    ctx.globalCompositeOperation = 'destination-out';
    for (const points of projectedRings) {
      ctx.beginPath();
      ctx.moveTo(points[0].x, points[0].y);
      for (let i = 1; i < points.length; i++) ctx.lineTo(points[i].x, points[i].y);
      ctx.closePath();
      ctx.fill();
    }

    // A restrained cool tint and a double-stroke boundary make the selected area
    // stand out without hiding the bus coverage colors underneath it.
    ctx.globalCompositeOperation = 'source-over';
    ctx.fillStyle = 'rgba(78, 155, 220, 0.045)';
    for (const points of projectedRings) {
      ctx.beginPath();
      ctx.moveTo(points[0].x, points[0].y);
      for (let i = 1; i < points.length; i++) ctx.lineTo(points[i].x, points[i].y);
      ctx.closePath();
      ctx.fill();
    }
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.strokeStyle = 'rgba(255,255,255,0.96)';
    ctx.lineWidth = 4.2;
    for (const points of projectedRings) {
      ctx.beginPath();
      ctx.moveTo(points[0].x, points[0].y);
      for (let i = 1; i < points.length; i++) ctx.lineTo(points[i].x, points[i].y);
      ctx.closePath();
      ctx.stroke();
    }
    ctx.strokeStyle = '#1687d4';
    ctx.lineWidth = 2.1;
    for (const points of projectedRings) {
      ctx.beginPath();
      ctx.moveTo(points[0].x, points[0].y);
      for (let i = 1; i < points.length; i++) ctx.lineTo(points[i].x, points[i].y);
      ctx.closePath();
      ctx.stroke();
    }
    ctx.restore();
  }

  function drawRouteLayer() {
    const ctx = routeCanvas.getContext('2d');
    const width = routeCanvas.width / canvasDpr, height = routeCanvas.height / canvasDpr;
    ctx.setTransform(canvasDpr, 0, 0, canvasDpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    if ($('showLines').checked) {
      const visibleLines = new Set(lines.filter(line => line.showLine).map(line => line.id));
      ctx.lineWidth = 1.35;
      ctx.lineJoin = 'round'; ctx.lineCap = 'round';
      for (const path of analysis.routePaths) {
        if (path.lineId && !visibleLines.has(path.lineId)) continue;
        ctx.beginPath();
        let started = false;
        for (const coord of path.points) {
          const p = pixel(coord[0], coord[1]);
          if (!p) continue;
          if (!started) { ctx.moveTo(p.x, p.y); started = true; }
          else ctx.lineTo(p.x, p.y);
        }
        if (started) {
          ctx.strokeStyle = path.color || '#287fb3';
          ctx.globalAlpha = 0.72;
          ctx.stroke();
        }
      }
    }

    // The currently edited route is temporarily emphasized even when the regular
    // line layer is switched off, so its selected stop/waypoint positions are clear.
    if (activeHailEditor) {
      const line = lines.find(item => item.id === activeHailEditor.lineId);
      const nodes = line && line.lineFile.route && line.lineFile.route[activeHailEditor.direction];
      if (Array.isArray(nodes) && nodes.length > 1) {
        ctx.beginPath();
        let started = false;
        for (const node of nodes) {
          const p = node && pixel(node.lng, node.lat);
          if (!p) continue;
          if (!started) { ctx.moveTo(p.x, p.y); started = true; }
          else ctx.lineTo(p.x, p.y);
        }
        if (started) {
          ctx.save();
          ctx.setLineDash([6, 4]);
          ctx.lineWidth = 2.5;
          ctx.strokeStyle = '#e6a12b';
          ctx.globalAlpha = 0.95;
          ctx.stroke();
          ctx.restore();
        }
      }
    }
    ctx.setLineDash([]);
    ctx.globalAlpha = 1;
  }

  function drawCoverageLayer() {
    const ctx = coverageCanvas.getContext('2d');
    const width = coverageCanvas.width / canvasDpr, height = coverageCanvas.height / canvasDpr;
    ctx.setTransform(canvasDpr, 0, 0, canvasDpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    if (!$('showCoverage').checked) return;
    const coverageStations = analysis.coverageStations || analysis.stations;
    const mctx = coverageMask.getContext('2d');
    mctx.setTransform(canvasDpr, 0, 0, canvasDpr, 0, 0);
    // Reuse one off-screen mask for all four priority levels to keep memory use low.
    for (let cls = 0; cls <= 3; cls++) {
      mctx.globalCompositeOperation = 'source-over';
      mctx.globalAlpha = 1;
      mctx.clearRect(0, 0, width, height);
      mctx.fillStyle = '#fff'; mctx.strokeStyle = '#fff';
      mctx.beginPath();
      for (const station of coverageStations) {
        if (station.class !== cls) continue;
        const p = pixel(station.lng, station.lat);
        if (!p) continue;
        const r = radiusPixels(station.lat);
        if (p.x + r < 0 || p.y + r < 0 || p.x - r > width || p.y - r > height) continue;
        mctx.moveTo(p.x + r, p.y);
        mctx.arc(p.x, p.y, r, 0, Math.PI * 2);
      }
      mctx.fill();
      for (const feature of analysis.hailFeatures) {
        if (feature.class !== cls) continue;
        const points = feature.points;
        if (!points || points.length < 2) continue;
        const p0 = pixel(points[0][0], points[0][1]);
        if (!p0) continue;
        const r = radiusPixels(points[0][1]);
        mctx.beginPath(); mctx.moveTo(p0.x, p0.y);
        let any = p0.x >= -r && p0.x <= width + r && p0.y >= -r && p0.y <= height + r;
        let minX = p0.x, maxX = p0.x, minY = p0.y, maxY = p0.y;
        for (let i = 1; i < points.length; i++) {
          const p = pixel(points[i][0], points[i][1]);
          if (!p) continue;
          minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
          minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y);
          mctx.lineTo(p.x, p.y);
        }
        any = any || (maxX + r >= 0 && maxY + r >= 0 && minX - r <= width && minY - r <= height);
        if (any) {
          mctx.lineWidth = Math.max(1, 2 * r);
          mctx.lineCap = 'round'; mctx.lineJoin = 'round';
          mctx.stroke();
        }
      }
      mctx.globalCompositeOperation = 'source-in';
      mctx.fillStyle = COLORS[cls];
      mctx.fillRect(0, 0, width, height);
      mctx.globalCompositeOperation = 'source-over';
      ctx.globalCompositeOperation = 'destination-out';
      ctx.drawImage(coverageMask, 0, 0, width, height);
      ctx.globalCompositeOperation = 'source-over';
      ctx.globalAlpha = OPACITY;
      ctx.drawImage(coverageMask, 0, 0, width, height);
      ctx.globalAlpha = 1;
    }
    mctx.globalCompositeOperation = 'source-over';
    ctx.globalCompositeOperation = 'source-over';
    // Optional low-density overlap calculation: aggregate each unique
    // line-direction over its continuous coverage geometry at native canvas
    // pixel resolution. No coarse cells, visible grid, or per-segment counting.
    if ($('lowDensityOverlap').checked) {
      drawLowDensityOverlap(ctx, coverageStations, width, height);
    }
  }

  function drawLowDensityOverlap(ctx, stations, width, height) {
    const pixelWidth = coverageCanvas.width;
    const pixelHeight = coverageCanvas.height;
    const pixelCount = pixelWidth * pixelHeight;
    if (!pixelCount) return;

    const groups = new Map();
    const groupKey = item => `${String(item.lineId)}:${String(item.direction)}`;
    const getGroup = item => {
      if (!item) return null;
      const key = groupKey(item);
      let group = groups.get(key);
      if (!group) {
        group = { item, stations: [], features: [], minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
        groups.set(key, group);
      }
      return group;
    };
    const addBounds = (group, x, y, r) => {
      group.minX = Math.min(group.minX, x - r);
      group.minY = Math.min(group.minY, y - r);
      group.maxX = Math.max(group.maxX, x + r);
      group.maxY = Math.max(group.maxY, y + r);
    };

    for (const station of stations) {
      for (const item of (station.contributors || [])) {
        const group = getGroup(item);
        if (!group) continue;
        const p = pixel(station.lng, station.lat);
        if (!p) continue;
        const r = radiusPixels(station.lat);
        group.stations.push({ x: p.x, y: p.y, r });
        addBounds(group, p.x, p.y, r);
      }
    }
    for (const feature of (analysis.hailFeatures || [])) {
      const item = feature.contributor || {
        lineId: feature.lineId, lineName: feature.lineName,
        direction: feature.direction, known: feature.class !== 0,
        value: feature.class === 3 ? 31 : feature.class === 2 ? 11 : feature.class === 1 ? 1 : 0
      };
      const group = getGroup(item);
      if (!group || !feature.points || feature.points.length < 2) continue;
      const points = [];
      let maxR = 0;
      for (const coord of feature.points) {
        const p = pixel(coord[0], coord[1]);
        if (!p) continue;
        const r = radiusPixels(coord[1]);
        points.push({ x: p.x, y: p.y, r });
        maxR = Math.max(maxR, r);
      }
      if (points.length < 2) continue;
      group.features.push({ points, width: maxR * 2 });
      for (const p of points) addBounds(group, p.x, p.y, p.r);
    }

    const totals = new Uint32Array(pixelCount);
    const counts = new Uint16Array(pixelCount);
    const knownCounts = new Uint16Array(pixelCount);
    const minAlpha = new Uint8Array(pixelCount);
    minAlpha.fill(255);
    const maskCtx = coverageMask.getContext('2d', { willReadFrequently: true });
    maskCtx.setTransform(1, 0, 0, 1, 0, 0);
    const dpr = canvasDpr;

    for (const group of groups.values()) {
      if (!Number.isFinite(group.minX)) continue;
      const x0 = Math.max(0, Math.floor(group.minX * dpr));
      const y0 = Math.max(0, Math.floor(group.minY * dpr));
      const x1 = Math.min(pixelWidth, Math.ceil(group.maxX * dpr));
      const y1 = Math.min(pixelHeight, Math.ceil(group.maxY * dpr));
      const w = x1 - x0, h = y1 - y0;
      if (w <= 0 || h <= 0) continue;
      maskCtx.clearRect(x0, y0, w, h);
      maskCtx.fillStyle = '#fff';
      maskCtx.strokeStyle = '#fff';
      maskCtx.lineCap = 'round';
      maskCtx.lineJoin = 'round';
      for (const circle of group.stations) {
        maskCtx.beginPath();
        maskCtx.arc(circle.x * dpr, circle.y * dpr, circle.r * dpr, 0, Math.PI * 2);
        maskCtx.fill();
      }
      for (const feature of group.features) {
        maskCtx.beginPath();
        feature.points.forEach((p, i) => i ? maskCtx.lineTo(p.x * dpr, p.y * dpr) : maskCtx.moveTo(p.x * dpr, p.y * dpr));
        maskCtx.lineWidth = feature.width * dpr;
        maskCtx.stroke();
      }
      const data = maskCtx.getImageData(x0, y0, w, h).data;
      const known = group.item.known === true;
      const value = known ? Math.max(0, Number(group.item.value) || 0) : 0;
      for (let yy = 0; yy < h; yy++) {
        let src = yy * w * 4 + 3;
        let dest = (y0 + yy) * pixelWidth + x0;
        for (let xx = 0; xx < w; xx++, src += 4, dest++) {
          const alpha = data[src];
          if (alpha < 48) continue;
          counts[dest]++;
          if (known) { totals[dest] += value; knownCounts[dest]++; }
          if (alpha < minAlpha[dest]) minAlpha[dest] = alpha;
        }
      }
    }

    const colorCtx = overlapColorCanvas.getContext('2d');
    const colorImage = colorCtx.createImageData(pixelWidth, pixelHeight);
    const eraseImage = maskCtx.createImageData(pixelWidth, pixelHeight);
    let hasOverlap = false;
    for (let i = 0, j = 0; i < pixelCount; i++, j += 4) {
      if (counts[i] < 2) continue;
      const known = knownCounts[i] > 0;
      const total = totals[i];
      // Preserve the requested 15 + 15 = 30 bidirectional red overlap.
      const cls = !known ? 0 : total >= 30 ? 3 : total <= 10 ? 1 : 2;
      const hex = COLORS[cls];
      const alpha = minAlpha[i];
      const opacity = Math.round(alpha * OPACITY);
      colorImage.data[j] = parseInt(hex.slice(1, 3), 16);
      colorImage.data[j + 1] = parseInt(hex.slice(3, 5), 16);
      colorImage.data[j + 2] = parseInt(hex.slice(5, 7), 16);
      colorImage.data[j + 3] = opacity;
      eraseImage.data[j] = eraseImage.data[j + 1] = eraseImage.data[j + 2] = 255;
      eraseImage.data[j + 3] = alpha;
      hasOverlap = true;
    }
    if (!hasOverlap) return;
    colorCtx.putImageData(colorImage, 0, 0);
    maskCtx.putImageData(eraseImage, 0, 0);
    ctx.save();
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'destination-out';
    ctx.drawImage(coverageMask, 0, 0, width, height);
    ctx.globalCompositeOperation = 'source-over';
    ctx.drawImage(overlapColorCanvas, 0, 0, width, height);
    ctx.restore();
  }



  function drawPointLayer() {
    const ctx = pointCanvas.getContext('2d');
    const width = pointCanvas.width / canvasDpr, height = pointCanvas.height / canvasDpr;
    ctx.setTransform(canvasDpr, 0, 0, canvasDpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    if ($('showStations').checked) {
      const zoom = map.getZoom();
      const radius = zoom >= 15 ? 2.5 : 1.8;
      const grouped = [[], [], [], []];
      for (const station of analysis.stations) {
        const p = pixel(station.lng, station.lat);
        if (!p || p.x < -5 || p.y < -5 || p.x > width + 5 || p.y > height + 5) continue;
        grouped[station.class].push({ x: p.x, y: p.y, partial: station.partial });
      }
      for (let cls = 0; cls <= 3; cls++) {
        ctx.beginPath();
        for (const p of grouped[cls]) { ctx.moveTo(p.x + radius, p.y); ctx.arc(p.x, p.y, radius, 0, Math.PI * 2); }
        ctx.fillStyle = COLORS[cls]; ctx.fill();
        ctx.beginPath();
        for (const p of grouped[cls]) if (p.partial) { ctx.moveTo(p.x + radius + 0.5, p.y); ctx.arc(p.x, p.y, radius + 0.5, 0, Math.PI * 2); }
        ctx.strokeStyle = '#fff'; ctx.lineWidth = 0.7; ctx.stroke();
      }
    }

    // Temporary node overlay while configuring a hail-and-ride segment.
    // It is intentionally drawn only for the currently edited line/direction.
    if (activeHailEditor) {
      const line = lines.find(item => item.id === activeHailEditor.lineId);
      const nodes = line && line.lineFile.route && line.lineFile.route[activeHailEditor.direction];
      if (Array.isArray(nodes)) {
        const startIndex = activeHailEditor.startIndex;
        const endIndex = activeHailEditor.endIndex;
        ctx.save();
        for (let index = 0; index < nodes.length; index++) {
          const node = nodes[index];
          const p = node && pixel(node.lng, node.lat);
          if (!p || p.x < -24 || p.y < -24 || p.x > width + 24 || p.y > height + 24) continue;
          const isStart = index === startIndex;
          const isEnd = index === endIndex;
          const isSelected = isStart || isEnd;
          const r = isSelected ? 8 : 4;
          ctx.beginPath();
          ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
          ctx.fillStyle = isStart ? '#22a06b' : isEnd ? '#ed8b25' : (node.type === 'station' ? '#1769aa' : '#e2b530');
          ctx.fill();
          ctx.lineWidth = isSelected ? 2.5 : 1.3;
          ctx.strokeStyle = '#fff';
          ctx.stroke();
          if (isSelected) {
            const label = `${index + 1} ${node.name || (node.type === 'station' ? '站点' : '途经点')}`;
            ctx.font = 'bold 11px Microsoft YaHei, sans-serif';
            const textWidth = Math.min(190, ctx.measureText(label).width);
            const boxWidth = textWidth + 12;
            const labelX = Math.max(3, Math.min(width - boxWidth - 3, p.x + 11));
            const labelY = Math.max(17, Math.min(height - 4, p.y - 10));
            ctx.fillStyle = isStart ? '#167b50' : '#b96312';
            ctx.fillRect(labelX, labelY - 14, boxWidth, 19);
            ctx.fillStyle = '#fff';
            ctx.fillText(label, labelX + 6, labelY);
          }
        }
        ctx.restore();
      }
    }
  }

  function nearestStation(lng, lat) {
    if (!analysis || !analysis.stations.length) return null;
    let best = null;
    let bestDistance = analysis.stationFitEnabled ? Math.max(42, Number(analysis.stationFitDistanceMeters) || 100) : 42;
    for (const station of analysis.stations) {
      const dLat = (station.lat - lat) * 110540;
      const dLng = (station.lng - lng) * 111320 * Math.cos(lat * Math.PI / 180);
      const distance = Math.sqrt(dLat * dLat + dLng * dLng);
      if (distance < bestDistance) { bestDistance = distance; best = station; }
    }
    return best ? { station: best, distance: bestDistance } : null;
  }

  function fitNetworkOnce() {
    if (hasAutoFittedNetwork || !map || !AMapRef || !analysis || !analysis.stations.length) return;
    let minLng = Infinity, minLat = Infinity, maxLng = -Infinity, maxLat = -Infinity;
    for (const station of analysis.stations) {
      minLng = Math.min(minLng, station.lng); maxLng = Math.max(maxLng, station.lng);
      minLat = Math.min(minLat, station.lat); maxLat = Math.max(maxLat, station.lat);
    }
    hasAutoFittedNetwork = true;
    if (Math.abs(maxLng - minLng) < 0.00015 && Math.abs(maxLat - minLat) < 0.00015) {
      map.setZoomAndCenter(15, [(minLng + maxLng) / 2, (minLat + maxLat) / 2]);
      return;
    }
    const corners = [
      [minLng, minLat], [minLng, maxLat], [maxLng, minLat], [maxLng, maxLat]
    ].map(position => new AMapRef.Marker({ position, opacity: 0 }));
    map.add(corners);
    map.setFitView(corners, false, [70, 70, 70, 70]);
    map.remove(corners);
  }

  function focusLineOnMap(line, direction) {
    if (!map || !AMapRef || !line) return;
    const nodes = line.lineFile.route && line.lineFile.route[direction] || [];
    const path = nodes.filter(node => node && Number.isFinite(Number(node.lng)) && Number.isFinite(Number(node.lat)))
      .map(node => [Number(node.lng), Number(node.lat)]);
    if (!path.length) return;
    if (path.length === 1) {
      map.setZoomAndCenter(Math.max(15, map.getZoom()), path[0]);
      return;
    }
    let temporary = null;
    try {
      temporary = new AMapRef.Polyline({ path, strokeOpacity: 0, strokeWeight: 1, zIndex: 1 });
      map.add(temporary);
      map.setFitView([temporary], false, [90, 90, 90, 90]);
      window.setTimeout(() => { try { if (map && temporary) map.remove(temporary); } catch (_) {} }, 500);
    } catch (error) {
      if (temporary) { try { map.remove(temporary); } catch (_) {} }
      const middle = path[Math.floor(path.length / 2)];
      if (middle) map.setCenter(middle);
      console.warn('[BNAA] 无法自动定位当前线路：', error);
    }
  }

  function clearMapQuery() {
    mapQueryActive = false; mapQueryPoint = null;
    if (queryPointMarker) queryPointMarker.setMap(null);
    if (nearestStationMarker) nearestStationMarker.setMap(null);
    if (nearestStationLine) nearestStationLine.setMap(null);
    queryPointMarker = nearestStationMarker = nearestStationLine = null;
    if (selectedStationMarker) selectedStationMarker.setMap(null);
    selectedStationMarker = null; selectedStationId = null;
    $('stationInfoSection').hidden = true;
  }

  function distancePointToSegmentMeters(point, a, b) {
    const lat0=point.lat*Math.PI/180, sx=111320*Math.cos(lat0), sy=110540;
    const px=point.lng*sx, py=point.lat*sy, ax=a[0]*sx, ay=a[1]*sy, bx=b[0]*sx, by=b[1]*sy;
    const dx=bx-ax, dy=by-ay, den=dx*dx+dy*dy;
    const t=den?Math.max(0,Math.min(1,((px-ax)*dx+(py-ay)*dy)/den)):0;
    return Math.hypot(px-(ax+t*dx),py-(ay+t*dy));
  }

  function showNearbyRouteInfo(lng,lat) {
    if (!analysis) {
      showToast('线路分析尚未就绪', '请先导入线路，并等待站点与线路空间分析完成。', true);
      return;
    }
    const found=new Map();
    for (const path of analysis.routePaths||[]) {
      let near=false;
      for (let i=1;i<path.points.length;i++) {
        if (distancePointToSegmentMeters({lng,lat},path.points[i-1],path.points[i])<=50) { near=true; break; }
      }
      if (!near) continue;
      const line=lines.find(x=>x.id===path.lineId); if (!line) continue;
      const direction=path.direction==='上行'?'up':'down';
      const key=path.lineId+':'+direction;
      if (found.has(key)) continue;
      const raw=direction==='up'?line.upTrips:line.downTrips;
      const known=String(raw||'').trim()!=='';
      found.set(key,{lineName:path.lineName,direction:path.direction,serviceType:line.serviceType,raw,known});
    }
    const items=Array.from(found.values());
    $('stationInfoSection').hidden=false;
    $('stationInfo').innerHTML=`<div class="station-title">点击位置附近 50 米的线路</div><div class="station-meta">${items.length} 个线路方向 · 按线路方向去重</div><div class="station-lines">${items.length?items.map(x=>`<div><b>${escapeHtml(x.lineName)}</b> · ${x.direction}<br><span class="text-muted">${escapeHtml(x.serviceType)} · ${x.known?escapeHtml(x.raw)+' 班/日':'班次未知'}</span></div>`).join(''):'附近 50 米内未发现已导入的公交线路。'}</div>`;
    mapQueryActive=true; mapQueryPoint={lng,lat};
  }

  function showNearestStationQuery(lng,lat) {
    if (!analysis || !analysis.stations.length) return showToast('暂无站点', '请先导入线路数据。', true);
    let best=null, bestDistance=Infinity;
    for (const station of analysis.stations) {
      const d=distancePointToSegmentMeters({lng,lat},[station.lng,station.lat],[station.lng,station.lat]);
      if (d<bestDistance) {bestDistance=d;best=station;}
    }
    clearMapQuery();
    if (!best) return;
    queryPointMarker=new AMapRef.Marker({position:[lng,lat],zIndex:1200,title:'双击位置',content:'<div style="width:12px;height:12px;border:2px solid #fff;background:#222;border-radius:50%;box-shadow:0 1px 5px #0008"></div>',offset:new AMapRef.Pixel(-6,-6)});
    nearestStationMarker=new AMapRef.Marker({position:[best.lng,best.lat],zIndex:1201,title:best.name,content:'<div style="width:14px;height:14px;border:3px solid #fff;background:#e04f46;border-radius:50%;box-shadow:0 1px 5px #0008"></div>',offset:new AMapRef.Pixel(-7,-7)});
    nearestStationLine=new AMapRef.Polyline({path:[[lng,lat],[best.lng,best.lat]],strokeColor:'#e04f46',strokeWeight:2,strokeStyle:'dashed',zIndex:1200});
    queryPointMarker.setMap(map); nearestStationMarker.setMap(map); nearestStationLine.setMap(map);
    const info=analysis.stationFitEnabled?best:(analysis.infoGroups&&analysis.infoGroups[best.infoGroupKey])||best;
    const contributors=(info.contributors||best.contributors||[]).map(x=>`<div><b>${escapeHtml(x.lineName)}</b> · ${escapeHtml(x.direction)}<br><span class="text-muted">${escapeHtml(x.serviceType)} · ${x.known?escapeHtml(x.display)+' 班/日':'班次未知'}</span></div>`).join('');
    $('stationInfoSection').hidden=false;
    $('stationInfo').innerHTML=`<div class="station-title">最近公交站：${escapeHtml(best.name)}</div><div class="station-meta">直线距离约 ${Math.round(bestDistance)} 米</div><div class="station-meta">黑色标记为点击位置，红色标记为最近站点，虚线为两点连线。</div><div class="station-lines">${contributors||'暂无线路方向信息。'}</div>`;
    mapQueryActive=true; mapQueryPoint={lng,lat};
  }

  function handleMapSingleClick(lng,lat) {
    if (!$('enableStationInfo').checked && !$('enableMapPointTools').checked) return;
    if (mapQueryActive) { clearMapQuery(); return; }
    if ($('enableStationInfo').checked) {
      const found=nearestStation(lng,lat);
      if (found && found.distance <= 20) { showStationInfo(found.station,found.distance); mapQueryActive=true; mapQueryPoint={lng,lat}; return; }
    }
    if ($('enableMapPointTools').checked) showNearbyRouteInfo(lng,lat);
  }

  // Capture interactions on the map wrapper rather than relying solely on
  // AMap's synthetic click/dblclick events. This prevents the map's own
  // double-click zoom handler from consuming the query gesture first.
  function getMapCoordinatesFromPointer(event) {
    if (!map || !AMapRef || typeof map.containerToLngLat !== 'function') return null;
    const rect = $('map').getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    if (x < 0 || y < 0 || x > rect.width || y > rect.height) return null;
    try {
      const lnglat = map.containerToLngLat(new AMapRef.Pixel(x, y));
      if (!lnglat) return null;
      const lng = typeof lnglat.getLng === 'function' ? lnglat.getLng() : lnglat.lng;
      const lat = typeof lnglat.getLat === 'function' ? lnglat.getLat() : lnglat.lat;
      return Number.isFinite(Number(lng)) && Number.isFinite(Number(lat))
        ? { lng: Number(lng), lat: Number(lat) } : null;
    } catch (error) {
      console.warn('[BNAA] 无法将地图点击位置转换为经纬度：', error);
      return null;
    }
  }

  function isMapUiInteraction(event) {
    const target = event.target;
    return !!(target && typeof target.closest === 'function' && target.closest(
      '#stationInfoSection, .map-attribution, #mapHint, #mapStatus, #mapLoading'
    ));
  }

  function attachMapPointHandlers() {
    const host = $('map').parentElement; // .map-area, above AMap's own DOM listeners
    if (!host) return;
    detachMapPointHandlers();

    mapInteractionElement = host;
    mapNativeClickHandler = event => {
      if (event.button !== 0 || isMapUiInteraction(event)) return;
      if (!$('enableStationInfo').checked && !$('enableMapPointTools').checked) return;

      // The second click of a double-click has detail === 2. Cancel the
      // pending single-click action; the dblclick handler below owns it.
      if (event.detail > 1) {
        if (mapClickTimer) { clearTimeout(mapClickTimer); mapClickTimer = null; }
        return;
      }
      const position = getMapCoordinatesFromPointer(event);
      if (!position) return;
      if (mapClickTimer) clearTimeout(mapClickTimer);
      mapClickTimer = window.setTimeout(() => {
        mapClickTimer = null;
        handleMapSingleClick(position.lng, position.lat);
      }, 280);
    };

    mapNativeDoubleClickHandler = event => {
      if (isMapUiInteraction(event) || !$('enableMapPointTools').checked) return;
      if (mapClickTimer) { clearTimeout(mapClickTimer); mapClickTimer = null; }
      // Stop AMap's native double-click zoom before it reaches its handlers.
      event.preventDefault();
      event.stopPropagation();
      if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation();
      const position = getMapCoordinatesFromPointer(event);
      if (position) showNearestStationQuery(position.lng, position.lat);
    };

    host.addEventListener('click', mapNativeClickHandler, true);
    host.addEventListener('dblclick', mapNativeDoubleClickHandler, true);
  }

  function detachMapPointHandlers() {
    if (mapInteractionElement && mapNativeClickHandler) {
      mapInteractionElement.removeEventListener('click', mapNativeClickHandler, true);
    }
    if (mapInteractionElement && mapNativeDoubleClickHandler) {
      mapInteractionElement.removeEventListener('dblclick', mapNativeDoubleClickHandler, true);
    }
    mapInteractionElement = null;
    mapNativeClickHandler = null;
    mapNativeDoubleClickHandler = null;
    if (mapClickTimer) { clearTimeout(mapClickTimer); mapClickTimer = null; }
  }

  function updateMapPointInteractionMode() {
    if (map && typeof map.setStatus === 'function') {
      // While map-position tools are active, double-click belongs to the
      // nearest-station query and must not zoom the map.
      map.setStatus({ doubleClickZoom: !$('enableMapPointTools').checked });
    }
  }

  function showStationInfo(station, distance) {
    if (!$('enableStationInfo').checked) return;
    selectedStationId = station.id;
    $('stationInfoSection').hidden = false;
    const labels = ['未知', '低频 ≤10 班', '中频 11–30 班', '高频 ≥31 班'];
    const info = analysis.stationFitEnabled
      ? station
      : (analysis.infoGroups && analysis.infoGroups[station.infoGroupKey]) || station;
    const contributors = (info.contributors || station.contributors).map(item => `<div><b>${escapeHtml(item.lineName)}</b> · ${escapeHtml(item.direction)}<br><span class="text-muted">${escapeHtml(item.serviceType)} · ${item.known ? escapeHtml(item.display) + ' 班/日' : '班次未知'}${item.approximate ? ' · 约数/范围' : ''}</span></div>`).join('');
    const groupNote = analysis.stationFitEnabled
      ? `拟合站点，合并 ${station.sourceCount || 1} 个原始站点记录`
      : '同坐标站点仅合并显示线路信息，覆盖计算仍分别处理';
    const displayName = !analysis.stationFitEnabled && info.names && info.names.length > 1 ? info.names.join(' / ') : station.name;
    $('stationInfo').innerHTML = `<div class="station-title">${escapeHtml(displayName)}</div>
      <div class="station-meta">${labels[info.class == null ? station.class : info.class]} · 已知最低 ${info.total == null ? station.total : info.total} 班/日 · 距点击位置约 ${Math.round(distance)} 米</div>
      <div class="station-meta">经过 ${(info.contributors || station.contributors).length} 个线路方向${info.partial ? ' · <b style="color:#bd7b27">部分班次未知</b>' : ''}${info.approximate ? ' · 含约数' : ''}</div>
      <div class="station-meta">${escapeHtml(groupNote)}</div>
      <div class="station-lines">${contributors || '没有线路数据。'}</div>`;
    if (selectedStationMarker) selectedStationMarker.setMap(null);
    if (AMapRef && map) {
      selectedStationMarker = new AMapRef.Marker({
        position: [station.lng, station.lat],
        zIndex: 900,
        title: station.name,
        content: '<div style="width:12px;height:12px;border:3px solid #fff;background:#e04f46;border-radius:50%;box-shadow:0 1px 5px #0008"></div>',
        offset: new AMapRef.Pixel(-6, -6)
      });
      selectedStationMarker.setMap(map);
    }
  }

  function scheduleCoverageAnalysis() {
    clearTimeout(coverageTimer);
    if (!district || !analysis || !worker) {
      if (!district) $('districtStats').innerHTML = '<div class="empty-note">选择行政区域后计算覆盖面积。</div>';
      return;
    }
    coverageTimer = setTimeout(runCoverageAnalysis, 350);
  }

  function runCoverageAnalysis() {
    if (!district || !analysis || !worker) return;
    const requestId = ++requestCounter;
    pendingCoverage = requestId;
    $('districtStats').innerHTML = '<div class="empty-note">正在计算行政区域覆盖率…</div>';
    worker.postMessage({
      type: 'coverage', requestId,
      payload: {
        rings: district.rings,
        radius: currentRadius,
        gridSize: Number($('gridSizeInput').value) || 50,
        stations: (analysis.coverageStations || analysis.stations).map(s => ({ lng: s.lng, lat: s.lat, class: s.class })),
        hails: analysis.hailFeatures.map(h => ({ points: h.points, class: h.class }))
      }
    });
  }

  function renderDistrictStats(result) {
    if (!result || result.error) {
      $('districtStats').innerHTML = `<div class="empty-note">${escapeHtml(result && result.error || '统计失败。')}</div>`;
      return;
    }
    const p = Math.max(0, Math.min(100, result.coveragePercent || 0));
    const classes = [
      ['红色高频', result.classAreas.red, '#d94b48'],
      ['绿色中频', result.classAreas.green, '#269c69'],
      ['蓝色低频', result.classAreas.blue, '#3185c5'],
      ['灰色未知', result.classAreas.unknown, '#858b94']
    ];
    $('districtStats').innerHTML = `<div class="d-flex align-items-end justify-content-between"><div><div class="subtle">公交覆盖率（含未知班次区域）</div><div class="stat-big">${p.toFixed(2)}%</div></div><div class="text-end"><div class="subtle">已覆盖面积</div><b>${areaText(result.coveredArea)}</b></div></div>
      <div class="stat-track"><span style="width:${p}%"></span></div>
      <div class="stat-grid"><div class="stat-cell"><span>行政区域估算面积</span><b>${areaText(result.totalArea)}</b></div><div class="stat-cell"><span>未覆盖面积</span><b>${areaText(result.totalArea - result.coveredArea)}</b></div></div>
      <div class="mt-2">${classes.map(([name, area, color]) => `<div class="d-flex align-items-center justify-content-between" style="font-size:10px;margin:4px 0"><span><i style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${color};margin-right:6px"></i>${name}</span><b>${areaText(area)}</b></div>`).join('')}</div>
      <div class="stat-foot">网格分辨率：${result.actualGridSize} 米（设定 ${result.requestedGridSize} 米）；覆盖面积按互斥服务等级统计，边界采用网格中心抽样估算。</div>`;
  }

  function normalizeBoundary(boundary) {
    if (!Array.isArray(boundary)) return [];
    const points = [];
    for (const point of boundary) {
      if (Array.isArray(point)) points.push([Number(point[0]), Number(point[1])]);
      else if (point && typeof point.getLng === 'function') points.push([point.getLng(), point.getLat()]);
      else if (point && point.lng != null && point.lat != null) points.push([Number(point.lng), Number(point.lat)]);
    }
    return points.filter(point => Number.isFinite(point[0]) && Number.isFinite(point[1]));
  }

  function clearDistrictPolygons() {
    if (map && districtPolygons.length) map.remove(districtPolygons);
    districtPolygons = [];
  }

  function drawRestoredDistrict() {
    if (!district || !map || !AMapRef) return;
    clearDistrictPolygons();
    districtPolygons = district.rings.map(ring => new AMapRef.Polygon({
      path: ring,
      strokeColor: '#426e9b', strokeWeight: 1.6, strokeOpacity: 0.85,
      fillColor: '#6d9dc4', fillOpacity: 0.025, zIndex: 90
    }));
    map.add(districtPolygons);
    if (!$('showDistrict').checked) districtPolygons.forEach(p => p.hide());
    $('districtNameLabel').textContent = district.name;
    drawAll();
    scheduleCoverageAnalysis();
  }

  function searchDistrict() {
    $('stationInfoSection').hidden = true;
    const name = $('districtInput').value.trim();
    if (!name) return showToast('行政区划查询', '请输入行政区域名称。', true);
    if (!map || !AMapRef) return showToast('地图未加载', '请先设置高德地图 Key 并加载地图。', true);
    setBusy(true, '正在查询行政区划边界…');
    const search = new AMapRef.DistrictSearch({
      subdistrict: 0,
      extensions: 'all',
    });
    search.search(name, (status, result) => {
      setBusy(false);
      if (status !== 'complete' || !result || !result.districtList || !result.districtList.length) {
        showToast('没有找到行政区域', '请检查名称，或尝试输入更完整的区县名称。', true);
        return;
      }
      const item = result.districtList[0];
      const boundaries = item.boundaries || [];
      const rings = boundaries.map(normalizeBoundary).filter(ring => ring.length >= 3);
      if (!rings.length) return showToast('边界数据为空', '高德地图没有返回该区域的可用边界。', true);
      district = { name: item.name || name, adcode: item.adcode || '', rings };
      drawRestoredDistrict();
      try { map.setFitView(districtPolygons, false, [35, 35, 35, 35]); } catch (_) {}
      $('districtNameLabel').textContent = district.name;
      showToast('行政区划已加载', `${district.name}，共 ${rings.length} 个边界环。`);
    });
  }

  function ensureAmapLoader() {
    if (window.AMapLoader && typeof window.AMapLoader.load === 'function') {
      return Promise.resolve(window.AMapLoader);
    }
    if (amapLoaderPromise) return amapLoaderPromise;

    amapLoaderPromise = new Promise((resolve, reject) => {
      const existing = document.getElementById('amap-loader-script');
      if (existing) existing.remove();

      const script = document.createElement('script');
      script.id = 'amap-loader-script';
      script.src = 'https://webapi.amap.com/loader.js';
      script.async = true;

      let settled = false;
      const timer = window.setTimeout(() => {
        if (settled) return;
        settled = true;
        script.remove();
        reject(new Error('等待高德 loader.js 超时（20 秒）。请检查网络是否能够访问 https://webapi.amap.com/loader.js，或是否被浏览器插件、防火墙拦截。'));
      }, 20000);

      script.onload = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (window.AMapLoader && typeof window.AMapLoader.load === 'function') {
          resolve(window.AMapLoader);
        } else {
          reject(new Error('loader.js 已返回，但没有找到 AMapLoader.load。请尝试强制刷新页面，或检查是否有旧版/冲突的高德 JSAPI 脚本。'));
        }
      };
      script.onerror = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error('无法下载高德地图加载器（https://webapi.amap.com/loader.js）。这通常是网络连接、DNS、代理或浏览器拦截导致的，不是线路文件问题。'));
      };
      document.head.appendChild(script);
    }).catch(error => {
      amapLoaderPromise = null;
      throw error;
    });

    return amapLoaderPromise;
  }

  function describeAmapError(error) {
    let message = '';
    if (error && typeof error === 'object') {
      message = error.message || error.info || error.toString();
      if (error.error) message += '；' + String(error.error);
    } else {
      message = String(error || '未知错误');
    }
    message = message.replace(/^Error:\s*/i, '').trim();

    if (/INVALID_USER_DOMAIN|USER_DOMAIN/i.test(message)) {
      return '高德域名白名单校验失败。请在高德开放平台检查该 Web JSAPI Key 的域名白名单；本地启动脚本默认访问 http://localhost:8000，请允许 localhost。若你使用 127.0.0.1 或其他地址打开，也要确保实际访问域名与白名单一致。原始信息：' + message;
    }
    if (/INVALID_USER_SCODE|USERKEY.*SCODE|security.*code|scode/i.test(message)) {
      return '高德安全密钥校验失败。请检查 SecurityJsCode 是否与当前 Web JSAPI Key 配套，注意不要把 Key 填进安全密钥框。原始信息：' + message;
    }
    if (/INVALID_USER_KEY|USERKEY_PLAT_NOMATCH|key.*invalid|invalid.*key/i.test(message)) {
      return '高德 Key 无效或平台类型不匹配。请确认使用的是“Web端（JS API）”Key，而不是 Web 服务 API、Android 或 iOS Key；同时确认 Key 已启用。原始信息：' + message;
    }
    if (/QUOTA|OVER_LIMIT|LIMIT|SERVICE_NOT_AVAILABLE|INSUFFICIENT_PRIVILEGES/i.test(message)) {
      return '高德服务可能达到调用额度/频率限制，或当前 Key 没有对应服务权限。请检查开放平台的服务状态、配额及流量统计。原始信息：' + message;
    }
    if (/network|fetch|load failed|script error|timeout|timed out|failed to load|err_/i.test(message)) {
      return '高德地图资源加载遇到网络错误。请检查网络、代理、防火墙及浏览器扩展是否拦截 amap.com 请求。原始信息：' + message;
    }
    return message || '高德地图初始化失败，但没有收到可识别的错误信息。';
  }

  function loadMap(credentials) {
    const key = (credentials.key || '').trim();
    const securityCode = (credentials.securityCode || '').trim();
    if (!key) {
      $('mapHint').hidden = false;
      $('mapHint').querySelector('b').textContent = '地图 API Key 尚未设置';
      $('mapHint').querySelector('span').textContent = '请点击右上角设置高德地图 Web JSAPI Key。';
      setMapStatus('等待地图凭据');
      return;
    }

    const generation = ++mapLoadGeneration;
    mapCredentials = { key, securityCode };
    // Set security config before loading the JSAPI loader, so it is always present
    // before the first AMapLoader.load() call.
    window._AMapSecurityConfig = securityCode ? { securityJsCode: securityCode } : {};
    $('mapHint').hidden = false;
    $('mapHint').querySelector('b').textContent = '正在连接高德地图';
    $('mapHint').querySelector('span').textContent = '正在加载地图加载器和 JSAPI，请稍候…';
    setMapStatus('正在加载高德地图');

    ensureAmapLoader()
      .then(loader => {
        if (generation !== mapLoadGeneration) throw new Error('地图加载请求已被新的设置替代。');
        if (!securityCode) {
          console.warn('[BNAA] 未填写 SecurityJsCode。2021-12-02 后创建的高德 Key 通常需要配套安全密钥。');
        }
        return loader.load({
          key,
          version: '2.0',
          plugins: ['AMap.DistrictSearch']
        });
      })
      .then(AMap => {
        if (generation !== mapLoadGeneration) return;
        if (!AMap || typeof AMap.Map !== 'function') {
          throw new Error('高德 JSAPI 加载结果不完整，未返回 AMap.Map。');
        }
        AMapRef = AMap;
        detachMapPointHandlers();
        if (map) { try { map.destroy(); } catch (_) {} map = null; }

        const mapElement = $('map');
        const rect = mapElement.getBoundingClientRect();
        if (rect.width < 10 || rect.height < 10) {
          throw new Error('地图容器尺寸异常（宽或高小于 10 像素）。请检查页面缩放或窗口布局后重试。');
        }

        // Keep one Satellite layer instance for the lifetime of this map.
        // Reusing it avoids stale tile layers after repeated add/remove cycles.
        satelliteLayer = typeof AMap.TileLayer?.Satellite === 'function'
          ? new AMap.TileLayer.Satellite({ zIndex: 4, opacity: 1 })
          : null;
        const mapOptions = {
          viewMode: '2D',
          zoom: 13,
          center: [114.50, 37.07],
          resizeEnable: true,
          rotateEnable: false,
          pitchEnable: false,
          doubleClickZoom: !$('enableMapPointTools').checked,
          features: ['bg', 'road', 'point'],
          mapStyle: 'amap://styles/normal'
        };
        map = new AMap.Map('map', mapOptions);
        defaultMapLabelZIndex = typeof map.getLabelzIndex === 'function' ? map.getLabelzIndex() : null;
        isSatelliteMap = false;
        updateMapPointInteractionMode();
        attachMapPointHandlers();
        const canSwitchBaseMap = Boolean(satelliteLayer);
        $('mapLayerSwitch').disabled = !canSwitchBaseMap;
        $('mapLayerSwitch').textContent = canSwitchBaseMap ? '切换卫星底图' : '卫星底图不可用';
        $('baseMapCurrentLabel').textContent = canSwitchBaseMap
          ? '当前：公交地图'
          : '当前：公交地图（当前 JSAPI 不支持图层切换）';
        $('mapLayerSwitch').setAttribute('aria-pressed', 'false');

        let completed = false;
        const completeTimer = window.setTimeout(() => {
          if (completed || generation !== mapLoadGeneration) return;
          $('mapHint').hidden = false;
          $('mapHint').querySelector('b').textContent = '地图初始化尚未完成';
          $('mapHint').querySelector('span').textContent = 'JSAPI 已加载，但地图未在 20 秒内完成初始化。请检查 Key/安全密钥、网络是否能访问高德地图瓦片服务，并查看浏览器控制台。';
          setMapStatus('地图初始化超时');
        }, 20000);

        map.on('complete', () => {
          if (generation !== mapLoadGeneration) return;
          completed = true;
          clearTimeout(completeTimer);
          $('mapHint').hidden = true;
          setMapStatus('高德地图已连接');
          resizeCanvases();
          fitNetworkOnce();
          if (district) drawRestoredDistrict();
          drawAll();
        });
        map.on('moveend', scheduleRender);
        map.on('zoomchange', scheduleRender);
        map.on('resize', resizeCanvases);
        setTimeout(() => {
          if (generation === mapLoadGeneration && map) resizeCanvases();
        }, 800);
      })
      .catch(error => {
        if (generation !== mapLoadGeneration) return;
        const detail = describeAmapError(error);
        console.error('[BNAA] 高德地图加载失败：', error);
        detachMapPointHandlers();
        if (map) { try { map.destroy(); } catch (_) {} map = null; }
        AMapRef = null;
        $('mapHint').hidden = false;
        $('mapHint').querySelector('b').textContent = '地图加载失败';
        $('mapHint').querySelector('span').textContent = detail;
        setMapStatus('地图加载失败');
        showToast('地图加载失败', detail, true);
      });
  }

  function openMapSettings() {
    // The API settings dialog must remain available even when the map is not
    // connected. Do not depend on Bootstrap's JavaScript modal controller here.
    $('amapKeyInput').value = mapCredentials.key || '';
    $('amapSecurityInput').value = mapCredentials.securityCode || '';
    const modal = $('mapSettingsModal');
    modal.classList.add('show', 'map-settings-open');
    modal.style.display = 'block';
    modal.setAttribute('aria-hidden', 'false');
    document.body.classList.add('map-settings-open');
    window.requestAnimationFrame(() => $('amapKeyInput').focus());
  }

  function closeMapSettings() {
    const modal = $('mapSettingsModal');
    if (!modal) return;
    modal.classList.remove('show', 'map-settings-open');
    modal.style.display = 'none';
    modal.setAttribute('aria-hidden', 'true');
    document.body.classList.remove('map-settings-open');
  }

  // Credential setup is deliberately bound before the rest of the UI. A
  // failure in an unrelated feature must never prevent users from entering
  // or correcting their AMap credentials.
  function bindMapSettingsEvents() {
    const bind = (id, eventName, handler) => {
      const element = $(id);
      if (element) element.addEventListener(eventName, handler);
    };
    bind('mapSettingsBtn', 'click', openMapSettings);
    bind('openMapSettingsHintBtn', 'click', openMapSettings);
    bind('closeMapSettingsBtn', 'click', closeMapSettings);
    bind('cancelMapSettingsBtn', 'click', closeMapSettings);
    bind('mapSettingsModal', 'click', event => {
      if (event.target === $('mapSettingsModal')) closeMapSettings();
    });
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape' && $('mapSettingsModal') && $('mapSettingsModal').classList.contains('map-settings-open')) closeMapSettings();
    });
    bind('saveMapSettingsBtn', 'click', () => {
      const credentials = { key: $('amapKeyInput').value.trim(), securityCode: $('amapSecurityInput').value.trim() };
      if (!credentials.key) return showToast('Key 不能为空', '请输入高德地图 Web JSAPI Key。', true);
      localStorage.setItem('bnaa.mapCredentials', JSON.stringify(credentials));
      mapCredentials = credentials;
      closeMapSettings();
      loadMap(credentials);
    });
  }

  // Inline fallback handlers remain available if another startup handler fails.
  window.BNAAOpenMapSettings = openMapSettings;

  function bindEvents() {
    $('importLinesBtn').addEventListener('click', () => $('lineFiles').click());
    $('lineFiles').addEventListener('change', event => { handleLineFiles(event.target.files); event.target.value = ''; });
    $('openProjectBtn').addEventListener('click', () => $('projectFile').click());
    $('projectFile').addEventListener('change', event => { openProject(event.target.files[0]); event.target.value = ''; });
    $('exportProjectBtn').addEventListener('click', exportProject);
    $('exportCompatibleNetworkBtn').addEventListener('click', exportCompatibleNetwork);
    $('exportGeojsonBtn').addEventListener('click', exportGeoJSON);
    $('clearLinesBtn').addEventListener('click', () => {
      if (!lines.length) return;
      const count = lines.length;
      if (!confirm(`即将从地图和当前工程中删除全部 ${count} 条线路及其班次、招手即停配置。此操作无法撤销，确定继续吗？`)) return;
      lines = []; lineFingerprints = new Set(); analysis = null; linePage = 0; selectedStationId = null; activeHailEditor = null; hasAutoFittedNetwork = false;
      if (selectedStationMarker) selectedStationMarker.setMap(null);
      selectedStationMarker = null;
      $('stationInfoSection').hidden = true;
      $('lineSearch').value = '';
      $('projectName').textContent = '未命名工程';
      recalculate();
      $('districtStats').innerHTML = '<div class="empty-note">线路已清空。</div>';
      if (routeCanvas) routeCanvas.getContext('2d').clearRect(0, 0, routeCanvas.width, routeCanvas.height);
      if (coverageCanvas) coverageCanvas.getContext('2d').clearRect(0, 0, coverageCanvas.width, coverageCanvas.height);
      if (pointCanvas) pointCanvas.getContext('2d').clearRect(0, 0, pointCanvas.width, pointCanvas.height);
      showToast('地图线路已清空', `已删除 ${count} 条线路。`);
    });
    $('applyRadiusBtn').addEventListener('click', applyRadius);
    $('radiusInput').addEventListener('keydown', event => { if (event.key === 'Enter') applyRadius(); });
    $('showCoverage').addEventListener('change', drawAll);
    $('showLines').addEventListener('change', drawAll);
    $('showStations').addEventListener('change', drawAll);
    $('lowDensityOverlap').addEventListener('change', drawAll);
    $('fitStations').addEventListener('change', () => {
      $('stationFitDistance').disabled = !$('fitStations').checked;
      $('fitCoverageStations').disabled = !$('fitStations').checked;
      if (!$('fitStations').checked) $('fitCoverageStations').checked = false;
      requestAggregate();
    });
    $('fitCoverageStations').addEventListener('change', requestAggregate);
    $('stationFitDistance').addEventListener('change', () => {
      const value = Number($('stationFitDistance').value);
      if (!Number.isFinite(value) || value < 1 || value > 5000) {
        $('stationFitDistance').value = '100';
        return showToast('站点拟合距离无效', '请输入 1–5000 米之间的数值。', true);
      }
      requestAggregate();
    });
    $('enableMapPointTools').addEventListener('change', () => {
      if (!$('enableMapPointTools').checked) clearMapQuery();
      updateMapPointInteractionMode();
    });
    $('enableStationInfo').addEventListener('change', () => {
      if (!$('enableStationInfo').checked) {
        $('stationInfoSection').hidden = true;
        if (selectedStationMarker) selectedStationMarker.setMap(null);
        selectedStationMarker = null;
        selectedStationId = null;
      }
    });
    $('showDistrict').addEventListener('change', () => {
      districtPolygons.forEach(polygon => $('showDistrict').checked ? polygon.show() : polygon.hide());
      drawAll();
    });
    $('serviceTypeFilter').addEventListener('change', event => { serviceFilter = event.target.value; requestAggregate(); });
    $('searchDistrictBtn').addEventListener('click', searchDistrict);
    $('districtInput').addEventListener('focus', () => { clearMapQuery(); });
    $('districtInput').addEventListener('keydown', event => { if (event.key === 'Enter') searchDistrict(); });
    $('gridSizeInput').addEventListener('change', scheduleCoverageAnalysis);
    $('mapLayerSwitch').addEventListener('click', toggleBaseMap);
    $('lineSearch').addEventListener('input', () => { linePage = 0; renderLineList(); });
    $('prevLinePage').addEventListener('click', () => { linePage--; renderLineList(); });
    $('nextLinePage').addEventListener('click', () => { linePage++; renderLineList(); });
    $('closeStationInfo').addEventListener('click', () => {
      clearMapQuery();
    });
    window.addEventListener('resize', resizeCanvases);
    setupLineListEvents();
  }


  function toggleBaseMap() {
    if (!map || !AMapRef || !satelliteLayer) return;
    try {
      if (isSatelliteMap) {
        // Detach the only satellite instance, then restore the normal road map.
        if (typeof satelliteLayer.setMap === 'function') satelliteLayer.setMap(null);
        else map.remove(satelliteLayer);
        map.setFeatures(['bg', 'road', 'point']);
        if (typeof map.setLabelzIndex === 'function' && defaultMapLabelZIndex !== null && defaultMapLabelZIndex !== undefined && Number.isFinite(Number(defaultMapLabelZIndex))) {
          map.setLabelzIndex(Number(defaultMapLabelZIndex));
        }
        isSatelliteMap = false;
        $('mapLayerSwitch').textContent = '切换卫星底图';
        $('baseMapCurrentLabel').textContent = '当前：公交地图';
      } else {
        // Satellite imagery with place/POI labels only: hide the road feature
        // instead of adding the RoadNet layer (which also draws road lines).
        // Raise native basemap labels above the satellite tile layer so POI /
        // place names remain visible on the first switch.
        map.setFeatures(['bg', 'point']);
        if (typeof satelliteLayer.setMap === 'function') satelliteLayer.setMap(map);
        else map.add(satelliteLayer);
        if (typeof map.setLabelzIndex === 'function') map.setLabelzIndex(120);
        isSatelliteMap = true;
        $('mapLayerSwitch').textContent = '切换公交地图';
        $('baseMapCurrentLabel').textContent = '当前：卫星影像 + 地名（不显示道路）';
      }
      $('mapLayerSwitch').setAttribute('aria-pressed', String(isSatelliteMap));
      // Ask the renderer to refresh after changing both the base-map features
      // and tile layer in the same UI action.
      if (typeof map.getSize === 'function' && typeof map.resize === 'function') map.resize();
    } catch (error) {
      showToast('底图切换失败', String(error && error.message || error), true);
      console.error('[BNAA] 底图切换异常：', error);
    }
  }

  function applyRadius() {
    const value = Number($('radiusInput').value);
    if (!Number.isFinite(value) || value <= 0 || value > 10000) {
      showToast('半径数值无效', '请输入大于 0 且不超过 10000 米的数值。', true);
      return;
    }
    currentRadius = value;
    $('radiusInput').value = String(value);
    drawAll();
    scheduleCoverageAnalysis();
  }

  function init() {
    bindMapSettingsEvents();
    initWorker();
    bindEvents();
    resizeCanvases();
    mapCredentials = readStoredCredentials();
    updateSummary();
    setMapStatus('等待地图凭据');
    if (mapCredentials.key) loadMap(mapCredentials);
  }

  init();
})();
