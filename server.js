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

function getTodayDateStr() {
  return new Date().toLocaleDateString('uk-UA', { timeZone: 'Europe/Kyiv' });
}

function getEmptySchedules() {
  const obj = {};
  QUEUES.forEach(q => obj[q] = []);
  return obj;
}

let cachedData = {
  version: '5.3',
  date: getTodayDateStr(),
  oblenergoUpdatedAt: 'неизвестно',
  lastCheckedAt: null,
  rawHash: '',
  schedules: getEmptySchedules()
};

if (fs.existsSync(HISTORY_FILE)) {
  try {
    const saved = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
    if (saved.date === getTodayDateStr() && saved.oblenergoUpdatedAt !== 'неизвестно') {
      cachedData = saved;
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

// Преобразование почасового JSON-формата из GitHub-зеркала в интервалы ЧЧ:ММ–ЧЧ:ММ
function parseHourlyMirrorJson(mirrorData, todayStr) {
  const [dd, mm, yyyy] = todayStr.split('.');
  const isoDate = `${yyyy}-${mm}-${dd}`;
  const factData = mirrorData?.fact?.data || {};
  // Ищем ключ на сегодня по timestamp или берем первый актуальный день
  let dayObj = null;
  for (const ts of Object.keys(factData)) {
    const dStr = new Date(Number(ts) * 1000).toLocaleDateString('uk-UA', { timeZone: 'Europe/Kyiv' });
    if (dStr === todayStr) {
      dayObj = factData[ts];
      break;
    }
  }
  if (!dayObj) return null;

  const result = getEmptySchedules();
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

      // 'no' = весь час без света, 'first' = первые 30 мин, 'second' = вторые 30 мин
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
  });

  return {
    schedules: result,
    updateInfo: mirrorData?.fact?.update || null
  };
}

async function fetchFromMirror(todayStr, nowTime) {
  const mirrorUrls = [
    'https://raw.githubusercontent.com/Baskerville42/outage-data-ua/main/data/zaporizhzhiaoblenergo.json',
    'https://raw.githubusercontent.com/yaroslav2901/OE_OUTAGE_DATA/main/data/Zaporizhzhiaoblenergo.json'
  ];

  for (const url of mirrorUrls) {
    try {
      const res = await axios.get(url, { timeout: 10000 });
      const parsed = parseHourlyMirrorJson(res.data, todayStr);
      if (parsed) {
        const hasAnyData = QUEUES.some(q => parsed.schedules[q].length > 0);
        if (hasAnyData) {
          const cutoff = timeToMin(nowTime);
          const merged = { ...cachedData.schedules };
          QUEUES.forEach(q => {
            merged[q] = mergeIntervals(merged[q] || [], parsed.schedules[q], cutoff);
          });
          cachedData.schedules = merged;
          cachedData.oblenergoUpdatedAt = parsed.updateInfo
            ? `зеркало (${parsed.updateInfo})`
            : `обновлено в ${nowTime}`;
          cachedData.lastCheckedAt = nowTime;
          cachedData.rawHash = JSON.stringify(parsed.schedules);
          saveHistory();
          console.log(`[${nowTime}] Успешно получено через GitHub-зеркало! Очередь 5.1:`, cachedData.schedules['5.1']);
          return true;
        }
      }
    } catch (e) {
      console.log(`Зеркало ${url} недоступно:`, e.message);
    }
  }
  return false;
}

async function fetchOblenergoData() {
  const todayStr = getTodayDateStr();
  const nowTime = new Date().toLocaleTimeString('uk-UA', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Kyiv' });

  if (cachedData.date !== todayStr) {
    cachedData = {
      version: '5.3',
      date: todayStr,
      oblenergoUpdatedAt: 'ожидание данных на сегодня',
      lastCheckedAt: null,
      rawHash: '',
      schedules: getEmptySchedules()
    };
  }

  // 1. Пробуем прямой запрос на zoe.com.ua (быстрый таймаут 8 сек)
  try {
    const { data: html } = await axios.get('https://www.zoe.com.ua/outage/', {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Accept-Language': 'uk-UA,uk;q=0.9,ru;q=0.8'
      },
      timeout: 8000
    });

    const $ = cheerio.load(html);
    $('script, style, nav, header, footer').remove();
    $('br').replaceWith('\n');
    $('p, div, li, h1, h2, h3, h4, tr').after('\n');
    const rawPageText = $('.entry-content, main, body').first().text();

    const sections = rawPageText.split(/(?=(?:ОНОВЛЕНО|ВВЕДЕНО|СКАСОВАНО|ГРАФІК[ИІ]?|ДІЯТИМУТЬ)\s+(?:ГПВ|ГРАФІК))/i);
    const dayNum = new Date().toLocaleDateString('uk-UA', { day: 'numeric', timeZone: 'Europe/Kyiv' });
    const monthNames = ['січня', 'лютого', 'березня', 'квітня', 'травня', 'червня', 'липня', 'серпня', 'вересня', 'жовтня', 'листопада', 'грудня'];
    const monthName = monthNames[new Date().getMonth()];
    const todayPattern = new RegExp(`(${dayNum}\\s+${monthName}|${todayStr.slice(0, 5)})`, 'i');

    const todayGpvSections = [];
    for (const sec of sections) {
      const headChunk = sec.trim().slice(0, 180).replace(/\s+/g, ' ');
      const isGpv = /(?:ГПВ|погодинних\s+відключень)/i.test(headChunk);
      const isEmergency = /(?:аварійних|ГАВ|СГАВ)/i.test(headChunk);
      const hasQueues = /1\.1\s*:/.test(sec) && /5\.1\s*:/.test(sec);

      if (isGpv && !isEmergency && todayPattern.test(headChunk) && hasQueues) {
        const timeMatch = headChunk.match(/(?:оновлено|станом на)[^\d]{0,10}(\d{1,2}:\d{2})/i);
        todayGpvSections.push({
          updateTime: timeMatch ? timeMatch[1] : null,
          schedules: parseQueuesFromText(sec)
        });
      }
    }

    if (todayGpvSections.length > 0) {
      const reversedSections = [...todayGpvSections].reverse();
      let mergedDaySchedules = { ...cachedData.schedules };

      reversedSections.forEach(sec => {
        const cutoff = sec.updateTime ? timeToMin(sec.updateTime) : timeToMin(nowTime);
        QUEUES.forEach(q => {
          mergedDaySchedules[q] = mergeIntervals(mergedDaySchedules[q] || [], sec.schedules[q], cutoff);
        });
      });

      const latestSection = todayGpvSections[0];
      cachedData.schedules = mergedDaySchedules;
      cachedData.oblenergoUpdatedAt = latestSection.updateTime
        ? `сегодня в ${latestSection.updateTime}`
        : `сегодня (${nowTime})`;
      cachedData.lastCheckedAt = nowTime;
      cachedData.rawHash = JSON.stringify(latestSection.schedules);

      saveHistory();
      console.log(`[${nowTime}] Успешно напрямую с zoe.com.ua! Редакций: ${todayGpvSections.length}`);
      return;
    }
  } catch (err) {
    console.log(`[${nowTime}] Прямой доступ к zoe.com.ua недоступен (${err.message}), переключаемся на GitHub-зеркало...`);
  }

  // 2. Резервный мгновенный источник (GitHub-зеркало парсера из Украины)
  const ok = await fetchFromMirror(todayStr, nowTime);
  if (!ok) {
    console.error(`[${nowTime}] Не удалось получить данные ни напрямую, ни через зеркало.`);
  }
}

fetchOblenergoData();
setInterval(fetchOblenergoData, 5 * 60 * 1000);

app.get('/api/schedule', (req, res) => {
  res.json(cachedData);
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Сервер v5.3 запущен на http://localhost:${PORT}`));