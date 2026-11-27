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
    const carriedOver = cachedData.hasTomorrow ? cachedData.tomorrowSchedules : getEmptySchedules();
    cachedData = {
      version: '5.5',
      date: todayStr,
      tomorrowDate: tomorrowStr,
      oblenergoUpdatedAt: cachedData.hasTomorrow ? 'перенесено со вчера' : 'ожидание данных на сегодня',
      lastCheckedAt: null,
      schedules: carriedOver,
      tomorrowSchedules: getEmptySchedules(),
      hasTomorrow: false
    };
  }

  try {
    const { data: html } = await axios.get('https://www.zoe.com.ua/outage/', {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Accept-Language': 'uk-UA,uk;q=0.9,ru;q=0.8'
      },
      timeout: 6000
    });

    const $ = cheerio.load(html);
    $('script, style, nav, header, footer').remove();
    $('br').replaceWith('\n');
    $('p, div, li, h1, h2, h3, h4, tr').after('\n');
    const rawPageText = $('.entry-content, main, body').first().text();

    const sections = rawPageText.split(/(?=(?:ОНОВЛЕНО|ВВЕДЕНО|СКАСОВАНО|ГРАФІК[ИІ]?|ДІЯТИМУТЬ)\s+(?:ГПВ|ГРАФІК))/i);
    const monthNames = ['січня', 'лютого', 'березня', 'квітня', 'травня', 'червня', 'липня', 'серпня', 'вересня', 'жовтня', 'листопада', 'грудня'];

    const makeDateRegex = offset => {
      const d = new Date(Date.now() + offset * 24 * 60 * 60 * 1000);
      const dayNum = d.toLocaleDateString('uk-UA', { day: 'numeric', timeZone: 'Europe/Kyiv' });
      const mName = monthNames[d.getMonth()];
      const dStr = getKyivDateStr(offset).slice(0, 5);
      return new RegExp(`(${dayNum}\\s+${mName}|${dStr})`, 'i');
    };

    const todayPattern = makeDateRegex(0);
    const tomorrowPattern = makeDateRegex(1);

    const todayGpv = [];
    const tomorrowGpv = [];

    for (const sec of sections) {
      const headChunk = sec.trim().slice(0, 180).replace(/\s+/g, ' ');
      const isGpv = /(?:ГПВ|погодинних\s+відключень)/i.test(headChunk);
      const isEmergency = /(?:аварійних|ГАВ|СГАВ)/i.test(headChunk);
      const hasQueues = /1\.1\s*:/.test(sec) && /5\.1\s*:/.test(sec);

      if (isGpv && !isEmergency && hasQueues) {
        const timeMatch = headChunk.match(/(?:оновлено|станом на)[^\d]{0,10}(\d{1,2}:\d{2})/i);
        const parsed = {
          updateTime: timeMatch ? timeMatch[1] : null,
          schedules: parseQueuesFromText(sec)
        };
        if (todayPattern.test(headChunk)) todayGpv.push(parsed);
        else if (tomorrowPattern.test(headChunk)) tomorrowGpv.push(parsed);
      }
    }

    if (todayGpv.length > 0 || tomorrowGpv.length > 0) {
      if (todayGpv.length > 0) {
        const reversed = [...todayGpv].reverse();
        let merged = { ...cachedData.schedules };
        reversed.forEach(sec => {
          const cutoff = sec.updateTime ? timeToMin(sec.updateTime) : timeToMin(nowTime);
          QUEUES.forEach(q => {
            merged[q] = mergeIntervals(merged[q] || [], sec.schedules[q], cutoff);
          });
        });
        cachedData.schedules = merged;
      }

      if (tomorrowGpv.length > 0) {
        cachedData.tomorrowSchedules = tomorrowGpv[0].schedules;
        cachedData.hasTomorrow = true;
      }

      const latest = todayGpv[0] || tomorrowGpv[0];
      cachedData.oblenergoUpdatedAt = latest.updateTime
        ? `сегодня в ${latest.updateTime}`
        : `сегодня (${nowTime})`;
      cachedData.lastCheckedAt = nowTime;
      saveHistory();
      console.log(`[${nowTime}] Напрямую с zoe.com.ua! Завтра доступно: ${cachedData.hasTomorrow}`);
      return;
    }
  } catch (err) {
    console.log(`[${nowTime}] Прямой запрос недоступен, берём из зеркала...`);
  }

  await fetchFromMirror(todayStr, tomorrowStr, nowTime);
}

fetchOblenergoData();
setInterval(fetchOblenergoData, 5 * 60 * 1000);

app.get('/api/schedule', (req, res) => {
  res.json(cachedData);
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Сервер v5.5 запущен на http://localhost:${PORT}`));