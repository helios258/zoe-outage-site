const express = require('express');
const axios = require('axios');
const cheerio = require('cheerio');
const cors = require('cors');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(cors());
app.use(express.static(path.join(__dirname, 'public')));

const HISTORY_FILE = path.join(__dirname, 'history.json');
const QUEUES = ['1.1', '1.2', '2.1', '2.2', '3.1', '3.2', '4.1', '4.2', '5.1', '5.2', '6.1', '6.2'];

function getKyivDateStr(offsetDays = 0) {
  const d = new Date(Date.now() + offsetDays * 24 * 60 * 60 * 1000);
  return d.toLocaleDateString('uk-UA', { timeZone: 'Europe/Kyiv' });
}

function getEmptySchedules() {
  const obj = {};
  QUEUES.forEach(q => obj[q] = []);
  return obj;
}

let cachedData = {
  version: '5.5',
  date: getKyivDateStr(0),
  tomorrowDate: getKyivDateStr(1),
  oblenergoUpdatedAt: 'неизвестно',
  lastCheckedAt: null,
  schedules: getEmptySchedules(),
  tomorrowSchedules: getEmptySchedules(),
  hasTomorrow: false
};

if (fs.existsSync(HISTORY_FILE)) {
  try {
    const saved = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
    if (saved.date === getKyivDateStr(0)) {
      cachedData = {
        ...cachedData,
        ...saved,
        tomorrowDate: getKyivDateStr(1),
        tomorrowSchedules: saved.tomorrowSchedules || getEmptySchedules(),
        hasTomorrow: Boolean(saved.hasTomorrow)
      };
      console.log('Восстановлена история ГПВ за сегодня:', cachedData.date);
    }
  } catch (e) {
    console.error('Ошибка чтения history.json:', e.message);
  }
}

function saveHistory() {
  try {
    fs.writeFileSync(HISTORY_FILE, JSON.stringify(cachedData, null, 2), 'utf8');
  } catch (e) {
    console.error('Ошибка сохранения history.json:', e.message);
  }
}

function normalizeInterval(str) {
  const m = str.match(/(\d{1,2}:\d{2})\s*[–—-]\s*(\d{1,2}:\d{2})/);
  if (!m) return null;
  const pad = t => t.length === 4 ? '0' + t : t;
  return `${pad(m[1])}–${pad(m[2])}`;
}

function timeToMin(t) {
  const [h, m] = t.split(':').map(Number);
  return h * 60 + m;
}

function mergeIntervals(oldList, newList, cutoffMinutes) {
  const pastFromOld = oldList.filter(item => {
    const [start] = item.split('–');
    return timeToMin(start) < cutoffMinutes;
  });

  const combined = Array.from(new Set([...pastFromOld, ...newList]));
  combined.sort((a, b) => timeToMin(a.split('–')[0]) - timeToMin(b.split('–')[0]));
  return combined;
}

function parseQueuesFromText(text) {
  const result = {};
  QUEUES.forEach(q => {
    const escapedQ = q.replace('.', '\\.');
    const regex = new RegExp(`(?:^|\\n|\\r|\\s)${escapedQ}\\s*:\\s*([^\\n\\r]+)`, 'i');
    const match = text.match(regex);
    if (match && match[1]) {
      result[q] = match[1]
        .split(/[,;]/)
        .map(s => normalizeInterval(s))
        .filter(Boolean);
    } else {
      result[q] = [];
    }
  });
  return result;
}

function extractDayFromMirror(factData, targetDateStr) {
  let dayObj = null;
  for (const ts of Object.keys(factData)) {
    const dStr = new Date(Number(ts) * 1000).toLocaleDateString('uk-UA', { timeZone: 'Europe/Kyiv' });
    if (dStr === targetDateStr) {
      dayObj = factData[ts];
      break;
    }
  }
  if (!dayObj) return null;

  const result = getEmptySchedules();
  let hasAnyOutage = false;

  QUEUES.forEach(q => {
    const qKey = `GPV${q}`;
    const hoursMap = dayObj[qKey];
    if (!hoursMap) return;

    const intervals = [];
    let startMin = null;

    for (let h = 1; h <= 24; h++) {
      const state = hoursMap[String(h)];
      const hStart = (h - 1) * 60;
      const hMid = hStart + 30;
      const hEnd = h * 60;

      const firstOff = state === 'no' || state === 'first';
      const secondOff = state === 'no' || state === 'second';

      if (firstOff && startMin === null) startMin = hStart;
      if (!firstOff && startMin !== null) {
        intervals.push([startMin, hStart]);
        startMin = null;
      }

      if (secondOff && startMin === null) startMin = hMid;
      if (!secondOff && startMin !== null) {
        intervals.push([startMin, hMid]);
        startMin = null;
      }

      if (h === 24 && startMin !== null) {
        intervals.push([startMin, hEnd]);
      }
    }

    const fmt = m => {
      const hh = String(Math.floor(m / 60)).padStart(2, '0');
      const mmPart = String(m % 60).padStart(2, '0');
      return `${hh}:${mmPart}`;
    };

    result[q] = intervals.map(([s, e]) => `${fmt(s)}–${fmt(e)}`);
    if (result[q].length > 0) hasAnyOutage = true;
  });

  return { schedules: result, hasAnyOutage };
}

async function fetchFromMirror(todayStr, tomorrowStr, nowTime) {
  const mirrorUrl = 'https://raw.githubusercontent.com/yaroslav2901/OE_OUTAGE_DATA/main/data/Zaporizhzhiaoblenergo.json';

  try {
    const res = await axios.get(mirrorUrl, { timeout: 10000 });
    const factData = res.data?.fact?.data || {};
    const updateInfo = res.data?.fact?.update || null;

    const todayParsed = extractDayFromMirror(factData, todayStr);
    const tomorrowParsed = extractDayFromMirror(factData, tomorrowStr);

    if (todayParsed) {
      const cutoff = timeToMin(nowTime);
      const merged = { ...cachedData.schedules };
      QUEUES.forEach(q => {
        merged[q] = mergeIntervals(merged[q] || [], todayParsed.schedules[q], cutoff);
      });
      cachedData.schedules = merged;
    }

    if (tomorrowParsed && tomorrowParsed.hasAnyOutage) {
      cachedData.tomorrowSchedules = tomorrowParsed.schedules;
      cachedData.hasTomorrow = true;
    } else {
      cachedData.tomorrowSchedules = getEmptySchedules();
      cachedData.hasTomorrow = false;
    }

    if (todayParsed || (tomorrowParsed && tomorrowParsed.hasAnyOutage)) {
      cachedData.oblenergoUpdatedAt = updateInfo
        ? `зеркало (${updateInfo})`
        : `обновлено в ${nowTime}`;
      cachedData.lastCheckedAt = nowTime;
      saveHistory();
      console.log(`[${nowTime}] Обновлено через зеркало. Завтра доступно: ${cachedData.hasTomorrow}`);
      return true;
    }
  } catch (e) {
    console.log('Ошибка зеркала:', e.message);
  }
  return false;
}

async function fetchOblenergoData() {
  const todayStr = getKyivDateStr(0);
  const tomorrowStr = getKyivDateStr(1);
  const nowTime = new Date().toLocaleTimeString('uk-UA', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Kyiv' });

  if (cachedData.date !== todayStr) {