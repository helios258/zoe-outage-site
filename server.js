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
  version: '5.2',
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

async function fetchHtmlWithFallback() {
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'uk-UA,uk;q=0.9,ru;q=0.8'
  };

  try {
    const res = await axios.get('https://www.zoe.com.ua/outage/', { headers, timeout: 25000 });
    return res.data;
  } catch (err) {
    console.log('Прямой запрос zoe.com.ua не прошёл (' + err.message + '), пробуем через прокси-зеркало...');
    const proxyRes = await axios.get('https://api.allorigins.win/raw?url=' + encodeURIComponent('https://www.zoe.com.ua/outage/'), {
      timeout: 30000
    });
    return proxyRes.data;
  }
}

async function fetchOblenergoData() {
  try {
    const todayStr = getTodayDateStr();
    if (cachedData.date !== todayStr) {
      cachedData = {
        version: '5.2',
        date: todayStr,
        oblenergoUpdatedAt: 'ожидание данных на сегодня',
        lastCheckedAt: null,
        rawHash: '',
        schedules: getEmptySchedules()
      };
    }

    const html = await fetchHtmlWithFallback();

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
          header: headChunk,
          updateTime: timeMatch ? timeMatch[1] : null,
          schedules: parseQueuesFromText(sec)
        });
      }
    }

    const now = new Date();
    const nowTime = now.toLocaleTimeString('uk-UA', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Kyiv' });

    if (todayGpvSections.length === 0) {
      cachedData.lastCheckedAt = nowTime;
      saveHistory();
      console.log(`[${nowTime}] Блоки ГПВ на "${dayNum} ${monthName}" не найдены. Найдено секций всего: ${sections.length}`);
      return;
    }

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
      : `сегодня (проверено в ${nowTime})`;
    cachedData.lastCheckedAt = nowTime;
    cachedData.rawHash = JSON.stringify(latestSection.schedules);

    saveHistory();
    console.log(`[${nowTime}] Успешно! Редакций ГПВ за сегодня: ${todayGpvSections.length}. Обновлено облэнерго: ${cachedData.oblenergoUpdatedAt}`);
    console.log('Очередь 5.1:', cachedData.schedules['5.1']);

  } catch (error) {
    console.error('Ошибка парсинга:', error.message);
  }
}

fetchOblenergoData();
setInterval(fetchOblenergoData, 5 * 60 * 1000);

app.get('/api/schedule', (req, res) => {
  res.json(cachedData);
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Сервер v5.2 запущен на http://localhost:${PORT}`));