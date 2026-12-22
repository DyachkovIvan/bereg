import Draw from 'ol/interaction/Draw.js';
import Modify from 'ol/interaction/Modify.js';
import ScaleLine from 'ol/control/ScaleLine.js';
import LineString from 'ol/geom/LineString.js';
import Feature from 'ol/Feature.js';
import Point from 'ol/geom/Point.js';
import OlMap from 'ol/Map.js';
import View from 'ol/View.js';
import GeoJSON from 'ol/format/GeoJSON.js';
import VectorLayer from 'ol/layer/Vector.js';
import TileLayer from 'ol/layer/Tile.js';
import VectorSource from 'ol/source/Vector.js';
import OSM from 'ol/source/OSM.js';
import {fromLonLat, transformExtent} from 'ol/proj.js';
import {getRenderPixel} from 'ol/render.js';
import {getCenter} from 'ol/extent.js';
import {Circle, Fill, Icon, Stroke, Style, Text} from 'ol/style.js';
import './style.css';

const el = id => document.getElementById(id);
const format = new GeoJSON();
const base = new OSM();
const active = new TileLayer({source: base, className: 'active'});
const view = new View({center: fromLonLat([29.86, 59.89]), zoom: 12, maxZoom: 19});
const palette = new Map();
const keys = {routes: 'route_id', live: 'vehicle_id', stops: 'stop_key', custom: 'object_id'};
const routes = new VectorSource();
const stops = new VectorSource();
const custom = new VectorSource();
const buses = new VectorSource();
let number = '';
let direction = '';
let selected;
let allBuses = [];

const averages = new Map();
let arrivals = null;
let lastForecast = 0;
let fleetSignature = '';

async function loadArrivals(stop) {
  lastForecast = Date.now();
  try {
    const response = await fetch('/api/arrivals/' + stop.get('stop_key'), {signal: AbortSignal.timeout(4500)});
    if (!response.ok) throw new Error('Arrival service unavailable');
    const predictions = await response.json();
    if (selected === stop) {
      const first = predictions.findIndex(bus => bus.route_id === stop.get('route_id'));
      if (first > 0) predictions.unshift(...predictions.splice(first, 1));
      arrivals = predictions;
    }
  } catch {
    if (selected === stop) arrivals = [];
  }
  if (selected === stop) showDetails();
}

const routeOf = f => palette.get(f.get('route_id'));
const stale = f => Date.now() - Date.parse(f.get('observed_at')) > 30000;
function matches(f) {
  return (!number || routeOf(f)?.number === number) && (!direction || f.get('route_id') === direction);
}

// Keep only the transit corridor in colour, with a grey context map outside it.
const boundary = [
  [29.57,59.94],[29.66,59.96],[29.72,60.02],[29.82,60.02],[29.76,59.94],
  [29.87,59.91],[30.06,59.88],[30.26,59.92],[30.32,59.88],[30.29,59.81],
  [30.07,59.80],[29.88,59.83],[29.68,59.87],[29.57,59.91],
].map(p => fromLonLat(p));
active.on('prerender', event => {
  const ctx = event.context;
  ctx.save();
  ctx.beginPath();
  boundary.forEach((point, i) => {
    const pixel = getRenderPixel(event, map.getPixelFromCoordinate(point));
    if (i) ctx.lineTo(...pixel);
    else ctx.moveTo(...pixel);
  });
  ctx.closePath();
  ctx.clip();
});
active.on('postrender', event => event.context.restore());

function lineStyle(f) {
  if (!matches(f)) return null;
  const color = routeOf(f).color;
  return ['white', color].map((stroke, i) => new Style({
    zIndex: i, stroke: new Stroke({color: stroke, width: i ? 4 : 7}),
  }));
}

const fill = color => new Fill({color});
function areaStyle(color, label) {
  const border = new Stroke({color, width: 2});
  return new Style({
    stroke: border, fill: fill(color + '38'),
    image: new Circle({radius: 6, fill: fill(color), stroke: new Stroke({color: 'white', width: 2})}),
    text: label ? new Text({
      text: label, font: '600 12px Arial', offsetY: -18,
      fill: fill('#192637'), stroke: new Stroke({color: 'white', width: 4}),
    }) : undefined,
  });
}
const platformStyles = new WeakMap();
const stopLayer = new VectorLayer({
  source: stops,
  style: (f, resolution) => {
    if (!matches(f) || resolution > 24) return null;
    if (!platformStyles.has(f)) {
      const color = routeOf(f).color;
      const shape = f.getGeometry();
      const [a, b] = shape.getCoordinates()[0];
      const symbol = document.createElement('canvas');
      symbol.width = 28;
      symbol.height = 14;
      const ctx = symbol.getContext('2d');
      ctx.fillStyle = 'white';
      ctx.fillRect(0, 0, 28, 14);
      ctx.fillStyle = color;
      ctx.fillRect(3, 3, 22, 8);
      const overviewStyle = new Style({
        geometry: new Point(getCenter(shape.getExtent())),
        image: new Icon({
          img: symbol, scale: 0.5, rotateWithView: true,
          rotation: -Math.atan2(b[1] - a[1], b[0] - a[0]),
        }),
      });
      const platform = new Style({
        fill: fill(color), stroke: new Stroke({color: 'white', width: 1.5}),
      });
      const label = platform.clone();
      label.setText(areaStyle(color, f.get('name')).getText());
      platformStyles.set(f, {overviewStyle, platform, label});
    }
    const styles = platformStyles.get(f);
    if (resolution > 3) return styles.overviewStyle;
    return resolution < 1.4 ? styles.label : styles.platform;
  },
});
const customLayer = new VectorLayer({
  source: custom, style: f => areaStyle('#862bbd', f.get('label')),
});

function marker(f) {
  const route = routeOf(f);
  const color = stale(f) ? '#657486' : route.color;
  const chosen = selected?.getId() === f.getId();
  return new Style({
    zIndex: chosen ? 10 : 1,
    renderer([x, y], state) {
      const ctx = state.context;
      ctx.save();
      ctx.translate(x, y);
      ctx.scale(state.pixelRatio, state.pixelRatio);
      ctx.fillStyle = color;
      ctx.lineWidth = chosen ? 4 : 2;
      ctx.strokeStyle = chosen ? '#ffd441' : 'white';
      ctx.shadowColor = '#12283c66';
      ctx.shadowBlur = 5;
      ctx.beginPath();
      ctx.roundRect(-22, -12, 44, 24, 9);
      ctx.fill();
      ctx.shadowBlur = 0;
      ctx.stroke();
      ctx.save();
      const angle = f.get('bearing') * Math.PI / 180 + state.rotation;
      ctx.rotate(angle);
      const edge = Math.min(20 / Math.abs(Math.sin(angle)), 10 / Math.abs(Math.cos(angle)));
      ctx.beginPath();
      ctx.moveTo(-6, -edge);
      ctx.lineTo(0, -edge - 10);
      ctx.lineTo(6, -edge);
      ctx.stroke();
      ctx.fill();
      ctx.restore();
      ctx.fillStyle = 'white';
      ctx.font = 'bold 13px Arial';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(route.number, 0, 1);
      ctx.restore();
    },
  });
}
const busLayer = new VectorLayer({source: buses, style: marker});
const map = new OlMap({
  target: 'map', view,
  layers: [
    new TileLayer({source: base, className: 'inactive'}),
    active, new VectorLayer({source: routes, style: lineStyle}),
    customLayer, stopLayer, busLayer,
  ],
});
const places = {west: [29.76,59.91], center: [29.9,59.875], east: [30.24,59.86]};
function overview() {
  const extent = transformExtent([29.69,59.835,29.99,59.94], 'EPSG:4326', view.getProjection());
  view.fit(extent, {padding: [65,30,50,30]});
}
overview();
document.querySelectorAll('[data-place]').forEach(button => {
  button.onclick = () => view.animate({center: fromLonLat(places[button.dataset.place]), zoom: 13, duration: 350});
});

async function fetchLayer(name) {
  const params = new URLSearchParams({
    service: 'WFS', version: '2.0.0', request: 'GetFeature',
    typeNames: 'transport:spb_' + name, outputFormat: 'application/json', srsName: 'EPSG:4326',
  });
  const result = await fetch('/geoserver/transport/wfs?' + params, {
    cache: 'no-store', signal: AbortSignal.timeout(12000),
  });
  if (!result.ok) throw new Error('WFS HTTP ' + result.status);
  const features = format.readFeatures(await result.json(), {featureProjection: 'EPSG:3857'});
  for (const f of features) {
    // Primary keys are encoded in GeoServer feature IDs.
    if (f.get(keys[name]) == null) f.set(keys[name], String(f.getId()).split('.').pop());
    f.set('layer', name);
  }
  return features;
}

function control(text, click) {
  const button = document.createElement('button');
  button.textContent = text;
  button.onclick = click;
  return button;
}

function showDetails() {
  const panel = el('details');
  panel.hidden = !selected;
  if (!selected) return;
  panel.replaceChildren(control('×', () => select(undefined)));
  const f = selected;
  const route = routeOf(f);
  const title = document.createElement('b');
  title.textContent = route?.number || 'Мой слой';
  title.style.setProperty('--color', route?.color || '#862bbd');
  panel.append(title);
  function row(value) {
    const p = document.createElement('p');
    p.textContent = value;
    panel.append(p);
  }
  if (route) row(route.name);
  if (f.get('layer') === 'live') {
    row(f.get('vehicle_id') + ' · ' + (stale(f) ? 'Нет свежего GPS' : f.get('speed_kmh') + ' км/ч'));
    const track = control('Трек за 30 минут', () => showHistory(f));
    track.className = 'track';
    panel.append(track);
    row('Далее · ' + f.get('next_stop'));
    const metric = averages.get(f.get('vehicle_id'));
    if (metric && metric.get('route_id') === f.get('route_id') &&
        Date.now() - Date.parse(metric.get('observed_at')) < 30000) {
      row('Средняя за минуту · ' + metric.get('avg_speed') + ' км/ч');
    }
    row('Отставание от модели · ' + f.get('delay_sec') + ' с');
    row('GPS · ' + new Date(f.get('observed_at')).toLocaleTimeString('ru-RU'));
  } else if (f.get('layer') === 'stops') {
    row(f.get('name'));
    row('Ближайшие прибытия · прогноз модели');
    if (!arrivals) row('Получаем прогноз…');
    else if (!arrivals.length) row('Пока нет свежих данных');
    else for (const bus of arrivals.slice(0, 6)) {
      const seconds = Math.ceil(bus.arrival - Date.now() / 1000);
      const eta = seconds <= 0 ? 'На остановке' : seconds < 60 ? seconds + ' с' : Math.ceil(seconds / 60) + ' мин';
      row(bus.number + ' → ' + bus.destination + ' · ' + eta + ' · ' + bus.vehicle);
    }
  } else if (f.get('layer') === 'custom') {
    row(f.get('label'));
    const geom = f.getGeometry();
    if (geom.getType().endsWith('Polygon')) {
      const inside = allBuses.filter(bus => !stale(bus) && geom.intersectsCoordinate(bus.getGeometry().getCoordinates()));
      const names = new Set();
      for (const stop of stops.getFeatures()) {
        const center = getCenter(stop.getGeometry().getExtent());
        if (geom.intersectsCoordinate(center)) names.add([stop.get('name'),...center.map(Math.round)].join('|'));
      }
      row('В зоне · автобусов ' + inside.length + ', остановок ' + names.size);
      const counts = f.get('counts');
      if (counts) row('Мои слои · линий ' + counts.lines + ', точек ' + counts.points);
      if (inside.length) row('Маршруты · ' + [...new Set(inside.map(bus => routeOf(bus).number))].join(', '));
    }
  }
}

function select(f, focus = false) {
  tracks.clear();
  selected = f;
  arrivals = null;
  if (f?.get('layer') === 'stops') loadArrivals(f);
  if (f?.get('layer') === 'custom' && f.getGeometry().getType().endsWith('Polygon')) {
    fetch('/api/zones/' + f.get('object_id'))
      .then(response => response.json())
      .then(counts => {
        f.set('counts', counts);
        if (selected === f) showDetails();
      })
      .catch(() => { el('message').textContent = 'Не удалось подсчитать объекты зоны.'; });
  }
  if (focus && f) view.fit(f.getGeometry().getExtent(), {padding: [70,40,50,40], maxZoom: 16, duration: 300});
  showDetails();
  if (f) el('scroll').scrollTop = 0;
  busLayer.changed();
}

map.on('singleclick', event => {
  if (editing) return;
  const hit = map.forEachFeatureAtPixel(event.pixel, f => f, {hitTolerance: 6});
  select(hit);
});
el('stops').onchange = () => stopLayer.setVisible(el('stops').checked);

function updateFleet() {
  const visible = allBuses.filter(matches);
  const ids = new Set(visible.map(f => f.getId()));
  for (const old of buses.getFeatures()) {
    if (!ids.has(old.getId())) buses.removeFeature(old);
  }
  for (const f of visible) {
    if (!buses.getFeatureById(f.getId())) buses.addFeature(f);
  }
  if (selected?.get('layer') === 'live') selected = buses.getFeatureById(selected.getId());
  if (selected && selected.get('layer') !== 'stops') showDetails();
  if (arrivals && selected?.get('layer') === 'stops') showDetails();
  const live = visible.filter(f => !stale(f)).length;
  el('status').textContent = visible.length ? 'На линии ' + live + ' из ' + visible.length : 'Ожидание GPS';
  el('status').parentElement.classList.toggle('live', live > 0);
  el('total').textContent = 'Машины · ' + visible.length;
  const signature = visible.map(f => f.getId() + ':' + f.get('route_id')).join(',');
  if (signature === fleetSignature) return;
  fleetSignature = signature;
  el('fleet').replaceChildren(...visible.map(f => control(
    routeOf(f).number + ' → ' + routeOf(f).name.split(' → ')[1] + ' · ' + f.get('vehicle_id'),
    () => select(f, true),
  )));
}

function filter(line, leg = '') {
  number = line;
  direction = leg;
  const matching = routes.getFeatures().filter(f => routeOf(f).number === line);
  el('direction').hidden = !line;
  el('direction').replaceChildren(new Option('Оба направления', ''),
    ...matching.map(f => new Option(f.get('name'), f.get('route_id'))));
  el('direction').value = leg;
  for (const button of el('routes').children) button.setAttribute('aria-pressed', button.dataset.line === line);
  routes.changed();
  stops.changed();
  select(undefined);
  updateFleet();
  if (!line) return overview();
  const group = new VectorSource({features: matching.filter(matches)});
  view.fit(group.getExtent(), {padding: [70,40,60,40], duration: 350});
}

el('direction').onchange = () => filter(number, el('direction').value);
el('reset').onclick = () => filter('');

async function loadCustom() {
  const objects = await fetchLayer('custom');
  custom.clear(true);
  custom.addFeatures(objects);
  el('objects').hidden = !objects.length;
  el('objects').replaceChildren(new Option('Выберите объект', ''),
    ...objects.map(f => new Option(f.get('label'), f.get('object_id'))));
}
el('objects').onchange = () => select(custom.getFeatures().find(f => f.get('object_id') === el('objects').value), true);
el('upload').onclick = () => el('file').click();
el('file').onchange = async () => {
  const file = el('file').files[0];
  if (!file) return;
  el('upload').disabled = true;
  try {
    if (file.size > 2097152) throw new Error('Максимальный размер файла — 2 МБ.');
    const response = await fetch('/api/import', {
      method: 'POST', headers: {'Content-Type':'application/json'}, body: file,
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error);
    await loadCustom();
    const added = custom.getFeatures().filter(f => data.keys.includes(f.get('object_id')));
    if (!added.length) throw new Error('Сохранено. Обновите карту для загрузки слоя.');
    const focus = added.find(f => f.getGeometry().getType().endsWith('Polygon')) || added[0];
    el('objects').value = focus.get('object_id');
    select(focus);
    view.fit(new VectorSource({features: added}).getExtent(), {padding: [70,40,50,40], maxZoom: 16});
    el('message').textContent = 'Загружено объектов · ' + added.length;
  } catch (error) {
    el('message').textContent = error.message;
  } finally {
    el('file').value = '';
    el('upload').disabled = false;
  }
};

async function refresh() {
  try {
    if (routes.isEmpty()) {
      const [lines, zones] = await Promise.all([fetchLayer('routes'), fetchLayer('stops'), loadCustom()]);
      const unique = new Map();
      for (const f of lines) {
        const route = f.getProperties();
        palette.set(route.route_id, route);
        unique.set(route.number, route);
      }
      routes.addFeatures(lines);
      stops.addFeatures(zones);
      for (const line of [...unique.values()].sort((a,b) => a.number.localeCompare(b.number))) {
        const button = control(line.name.replace(' → ', ' ↔ '), () => filter(line.number));
        const badge = document.createElement('b');
        badge.textContent = line.number;
        badge.style.setProperty('--color', line.color);
        button.prepend(badge);
        button.dataset.line = line.number;
        el('routes').append(button);
      }
    }
    const response = await fetch('/api/live', {signal: AbortSignal.timeout(2300)});
    if (!response.ok) throw new Error('GPS unavailable');
    const events = await response.json();
    const previous = new Map(allBuses.map(f => [f.get('vehicle_id'), f]));
    for (const event of events) {
      if (!palette.has(event.route_id)) continue;
      const coords = fromLonLat([event.lon, event.lat]);
      const id = event.vehicle_id;
      let feature = previous.get(id);
      if (!feature) {
        feature = new Feature(new Point(coords));
        feature.setId(id);
        previous.set(id, feature);
      }
      if (feature.get('observed_at') === event.observed_at) continue;
      const delay = Math.round(Date.parse(event.observed_at) / 1000 - event.planned_at);
      feature.setProperties({...event, delay_sec: delay, layer: 'live'}, true);
      feature.getGeometry().setCoordinates(coords);
    }
    allBuses = [...previous.values()].sort((a,b) => a.getId().localeCompare(b.getId()));
    if (selected?.get('layer') === 'stops' && Date.now() - lastForecast > 5000) loadArrivals(selected);
    updateFleet();
  } catch (error) {
    el('status').textContent = 'Нет связи с картой · повтор через секунду';
    el('status').parentElement.classList.remove('live');
    console.error(error);
  } finally {
    setTimeout(refresh, 1000);
  }
}
refresh();

async function refreshAnalytics() {
  try {
    const metrics = await fetchLayer('live');
    for (const f of metrics) averages.set(f.get('vehicle_id'), f);
  } catch (error) {
    console.warn('Spark metrics unavailable', error);
  } finally {
    setTimeout(refreshAnalytics, 10000);
  }
}
refreshAnalytics();

const tracks = new VectorSource();
const drafts = new VectorSource();
const trackLayer = new VectorLayer({source: tracks, style: new Style({
  stroke: new Stroke({color: '#112c45', width: 5, lineDash: [8, 6]}),
})});
map.addLayer(trackLayer);
map.addLayer(new VectorLayer({source: drafts, style: areaStyle('#135bbe')}));
map.addControl(new ScaleLine());
for (const [title, layer] of [
  ['Маршруты', map.getLayers().item(2)], ['Автобусы', busLayer],
  ['Мои объекты', customLayer], ['История', trackLayer],
]) {
  const box = document.createElement('input');
  box.type = 'checkbox';
  box.checked = true;
  box.onchange = () => layer.setVisible(box.checked);
  const label = document.createElement('label');
  label.append(box, title);
  el('layers').append(label);
}

async function showHistory(bus) {
  const response = await fetch('/api/history/' + encodeURIComponent(bus.get('vehicle_id')));
  if (!response.ok) return alert('История временно недоступна');
  const points = await response.json();
  if (selected !== bus) return;
  if (points.length < 2) return alert('Для трека нужны два замера Spark.');
  tracks.clear();
  tracks.addFeature(new Feature(new LineString(points.map(p => fromLonLat(p)))));
  view.fit(tracks.getExtent(), {padding: [80,45,65,45], maxZoom: 16});
}

let editing;
let original;
function setEditor(interaction) {
  if (editing) map.removeInteraction(editing);
  editing = interaction;
  if (interaction) map.addInteraction(interaction);
  else drafts.clear();
  for (const id of ['cancel','title','save']) el(id).hidden = !editing;
  for (const id of ['draw','edit','remove','upload','objects']) el(id).disabled = !!editing;
}
function chosenObject() {
  if (selected?.get('layer') === 'custom') return selected;
  el('message').textContent = 'Сначала выберите объект в списке или на карте.';
}
el('draw').onclick = () => {
  original = undefined;
  el('title').value = 'Новая зона';
  const draw = new Draw({source: drafts, type: 'Polygon', stopClick: true});
  draw.once('drawend', () => {
    setEditor(new Modify({source: drafts}));
    el('message').textContent = 'Перетащите вершины или сохраните зону.';
  });
  setEditor(draw);
  el('message').textContent = 'Отметьте вершины. Двойной щелчок завершает контур.';
};
el('edit').onclick = () => {
  original = chosenObject();
  if (!original) return;
  drafts.addFeature(original.clone());
  el('title').value = original.get('label');
  setEditor(new Modify({source: drafts}));
  el('message').textContent = 'Перетащите вершины объекта и сохраните изменения.';
};
el('cancel').onclick = () => {
  setEditor(null);
  el('message').textContent = 'Изменения отменены.';
};
el('save').onclick = async () => {
  const feature = drafts.getFeatures()[0];
  if (!feature) return void (el('message').textContent = 'Сначала завершите контур.');
  const headers = {'Content-Type': 'application/json'};
  if (original) headers['X-Replace-Object'] = original.get('object_id');
  const properties = JSON.parse(original?.get('attributes') || '{}');
  properties.name = el('title').value.trim() || 'Зона';
  const geometry = format.writeGeometryObject(feature.getGeometry(), {featureProjection:'EPSG:3857'});
  el('save').disabled = true;
  try {
    const response = await fetch('/api/import', {
      method:'POST', headers, body:JSON.stringify({type:'Feature', geometry, properties}),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error);
    setEditor(null);
    await loadCustom();
    el('objects').value = data.keys[0];
    el('objects').onchange();
    el('message').textContent = 'Сохранено в PostGIS.';
  } catch (error) {
    el('message').textContent = error.message;
  } finally {
    el('save').disabled = false;
  }
};
el('remove').onclick = async () => {
  const feature = chosenObject();
  if (!feature || !confirm('Удалить «' + feature.get('label') + '»?')) return;
  const response = await fetch('/api/features/' + feature.get('object_id'), {method:'DELETE'});
  if (!response.ok) return alert('Не удалось удалить объект.');
  select(undefined);
  await loadCustom();
  el('message').textContent = 'Объект удалён.';
};
el('export').onclick = () => {
  const features = custom.getFeatures().map(f => ({
    type:'Feature', properties:JSON.parse(f.get('attributes')),
    geometry:format.writeGeometryObject(f.getGeometry(), {featureProjection:'EPSG:3857'}),
  }));
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([JSON.stringify({type:'FeatureCollection', features})],
    {type:'application/geo+json'}));
  link.download = 'bereg.geojson';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
};
