/**
 * Persistent Conversational Voice Appointment Booking Workflow
 *
 * Maintains structured multi-turn booking state across voice requests:
 *   ASK_SYMPTOMS -> CONFIRM_DEPARTMENT -> SELECT_DOCTOR -> SELECT_DATE -> SELECT_SLOT -> CONFIRM_BOOKING -> COMPLETED
 *
 * Reads real departments, active doctors, and free slots from Firestore.
 * Uses transactional createAppointment via confirmToken only after explicit patient confirmation.
 */

import dayjs from 'dayjs';
import { assertDbConnected } from '../config/firebase.js';
import { HOSPITAL_DEPARTMENTS, routeComplaintToDepartment } from './departmentRouting.js';
import { formatDoctorDisplayName } from './languageManager.js';
import {
  getHospitalTodayStr,
  getHospitalTimeStr,
  normalizeTo24HourTime,
  formatSlotTimeDisplay
} from '../utils/timezoneDate.js';
import { storeConfirmToken, consumeConfirmToken } from '../ai/tools.js';

const STATE_TTL_MS = 20 * 60 * 1000; // 20 minutes
const memoryStore = new Map();

export function createInitialBookingState(language = 'en-IN') {
  return {
    intent: 'BOOK_APPOINTMENT',
    stage: 'ASK_SYMPTOMS',
    symptoms: '',
    recommendedDepartment: null,
    selectedDepartment: null,
    availableDoctors: [],
    selectedDoctor: null,
    selectedDate: null,
    timeOfDayPreference: null,
    availableSlots: [],
    selectedTimeSlot: null,
    confirmationStatus: 'idle',
    confirmToken: null,
    appointmentId: null,
    language,
    updatedAt: Date.now()
  };
}

export async function getBookingState(userId, dbOverride = null) {
  if (!userId) return null;
  const cached = memoryStore.get(userId);
  if (cached) {
    if (Date.now() - cached.updatedAt > STATE_TTL_MS) {
      memoryStore.delete(userId);
    } else {
      return cached;
    }
  }

  try {
    const db = dbOverride || assertDbConnected();
    const snap = await db.collection('voiceBookingStates').doc(userId).get();
    if (!snap.exists) return null;
    const data = snap.data();
    if (!data || !data.updatedAt || Date.now() - data.updatedAt > STATE_TTL_MS) {
      await db.collection('voiceBookingStates').doc(userId).delete().catch(() => {});
      return null;
    }
    memoryStore.set(userId, data);
    return data;
  } catch {
    return null;
  }
}

export async function saveBookingState(userId, state, dbOverride = null) {
  if (!userId || !state) return;
  const next = { ...state, updatedAt: Date.now() };
  memoryStore.set(userId, next);
  try {
    const db = dbOverride || assertDbConnected();
    await db.collection('voiceBookingStates').doc(userId).set(next);
  } catch {
    // Non-fatal if Firestore persistence is temporarily unavailable; memoryStore remains active
  }
}

export async function clearBookingState(userId, dbOverride = null) {
  if (!userId) return;
  memoryStore.delete(userId);
  try {
    const db = dbOverride || assertDbConnected();
    await db.collection('voiceBookingStates').doc(userId).delete();
  } catch {
    // Non-fatal
  }
}

function getLangKey(langCode = 'en-IN') {
  return String(langCode || 'en-IN').split('-')[0].toLowerCase();
}

function t(langCode, map) {
  const lk = getLangKey(langCode);
  return map[lk] || map.en;
}

export function isBookingStartIntent(text = '') {
  const lower = String(text || '').toLowerCase();
  const isHowTo =
    /\b(how|step|steps|guide|instructions)\b/i.test(lower) ||
    /(ವಿಧಾನ|ಕ್ರಮ|ಹೇಗೆ|ఎలా|విధానం|कैसे|तरीका|विधि|எப்படி)/.test(text);
  if (isHowTo) return false;

  return (
    /\b(book|appointment|schedule)\b/i.test(lower) ||
    /(ಬುಕ್|ಅಪಾಯಿಂಟ್|ಅಪಾರ್ಟ್ಮೆಂಟ್|ಬುಕಿಂಗ್|అపాయింట్|బుక్|अपॉइंटमेंट|अपार्टमेंट|बुक|முன்பதிவு|அப்பாயிண்ட்மெண்ட்)/.test(text)
  );
}

function isAffirmative(text = '') {
  const lower = String(text || '').trim().toLowerCase();
  return (
    /\b(yes|yeah|yep|yup|sure|ok|okay|confirm|proceed|go ahead|book it|correct|right|fine|please do)\b/i.test(lower) ||
    /(ಹೌದು|ಸರಿ|ದೃಢೀಕರಿಸಿ|ಬುಕ್ ಮಾಡಿ|ಖಂಡಿತ|ಒಪ್ಪಿಗೆ|అవును|సరే|నిర్ధారించండి|हाँ|जी|सही|ठीक|ஆம்|சரி)/.test(text)
  );
}

function isNegative(text = '') {
  const lower = String(text || '').trim().toLowerCase();
  return (
    /^(no|nope|nah|don't|do not|not this)\b/i.test(lower) ||
    /(ಬೇಡ|ಇಲ್ಲ|ಅಲ್ಲ|వద్దు|కాదు|नहीं|मत|வேண்டாம்|இல்லை)/.test(text)
  );
}

function isCancelBooking(text = '') {
  const lower = String(text || '').trim().toLowerCase();
  return (
    /\b(cancel appointment|cancel booking|stop booking|abort|never mind|nevermind|cancel it|quit)\b/i.test(lower) ||
    lower === 'cancel' ||
    /(ರದ್ದುಮಾಡಿ|ರದ್ದು|ಕ್ಯಾನ್ಸಲ್|రద్దు|कैंसल|रद्द|ரத்து)/.test(text)
  );
}

function detectChangeRequest(text = '') {
  const lower = String(text || '').toLowerCase();
  if (/(change department|other department|different department|switch department)/i.test(lower) || /(ಬೇರೆ ವಿಭಾಗ|ವಿಭಾಗ ಬದಲಿಸಿ)/.test(text)) {
    return 'CHANGE_DEPARTMENT';
  }
  if (/(change doctor|other doctor|show other doctors|different doctor|another doctor)/i.test(lower) || /(ಬೇರೆ ವೈದ್ಯರು|ಇತರ ವೈದ್ಯರು|ವೈದ್ಯರನ್ನು ಬದಲಿಸಿ)/.test(text)) {
    return 'CHANGE_DOCTOR';
  }
  if (/(change date|other date|different date|another date|another day)/i.test(lower) || /(ಬೇರೆ ದಿನಾಂಕ|ದಿನಾಂಕ ಬದಲಿಸಿ)/.test(text)) {
    return 'CHANGE_DATE';
  }
  if (/(change slot|other slot|different time|change time|another time)/i.test(lower) || /(ಬೇರೆ ಸಮಯ|ಸಮಯ ಬದಲಿಸಿ)/.test(text)) {
    return 'CHANGE_SLOT';
  }
  return null;
}

export async function fetchHospitalDepartments(db) {
  try {
    const snap = await db.collection('departments').get();
    if (!snap.empty) {
      return snap.docs.map((d) => {
        const data = d.data();
        return {
          id: data.departmentId || d.id,
          name: data.name || data.departmentName || d.id,
          aliases: data.aliases || []
        };
      });
    }
  } catch {
    // Fallback to configured HOSPITAL_DEPARTMENTS metadata
  }
  return HOSPITAL_DEPARTMENTS.map((d) => ({
    id: d.id,
    name: d.name,
    aliases: d.aliases || []
  }));
}

export function matchDepartmentFromText(text = '', departments = []) {
  const lower = String(text || '').toLowerCase().trim();
  if (!lower) return null;

  // Direct Kannada/English department keywords
  const knAliases = {
    'dept-gen': ['ಜನರಲ್', 'ಸಾಮಾನ್ಯ', 'general'],
    'dept-card': ['ಹೃದಯ', 'ಕಾರ್ಡಿಯಾಲಜಿ', 'cardio', 'heart'],
    'dept-derm': ['ಚರ್ಮ', 'ಡರ್ಮಟಾಲಜಿ', 'derma', 'skin'],
    'dept-ped': ['ಮಕ್ಕಳ', 'ಪೀಡಿಯಾಟ್ರಿಕ್', 'pediatric', 'child'],
    'dept-orth': ['ಮೂಳೆ', 'ಆರ್ಥೋಪೆಡಿಕ್', 'ortho', 'bone'],
    'dept-ent': ['ಕಿವಿ', 'ಮೂಗು', 'ಗಂಟಲು', 'ent'],
    'dept-gyn': ['ಸ್ತ್ರೀರೋಗ', 'ಗೈನಕಾಲಜಿ', 'gynecology', 'gynae'],
    'dept-neuro': ['ನರರೋಗ', 'ನ್ಯೂರಾಲಜಿ', 'neuro']
  };

  for (const dept of departments) {
    const nameLower = dept.name.toLowerCase();
    if (lower.includes(nameLower) || lower === dept.id.toLowerCase()) {
      return dept;
    }
    const shortWord = nameLower.split(' ')[0];
    if (shortWord.length >= 3 && new RegExp(`\\b${shortWord}\\b`, 'i').test(lower)) {
      return dept;
    }
    const extra = knAliases[dept.id] || [];
    if (extra.some((k) => lower.includes(k))) {
      return dept;
    }
    if (Array.isArray(dept.aliases) && dept.aliases.some((a) => lower.includes(String(a).toLowerCase()))) {
      return dept;
    }
  }
  return null;
}

export async function fetchActiveDoctorsForDepartment(db, departmentId, departmentName = '') {
  try {
    let snap = await db.collection('doctors')
      .where('departmentId', '==', departmentId)
      .where('active', '==', true)
      .get();

    if (snap.empty && departmentName) {
      snap = await db.collection('doctors')
        .where('departmentName', '==', departmentName)
        .where('active', '==', true)
        .get();
    }

    if (snap.empty) {
      // Check without active filter in case legacy docs omit active: true
      const fallbackSnap = await db.collection('doctors')
        .where('departmentId', '==', departmentId)
        .get();
      snap = fallbackSnap;
    }

    return snap.docs
      .map((d) => {
        const data = d.data();
        if (data.active === false) return null;
        return {
          doctorId: data.doctorId || d.id,
          doctorName: formatDoctorDisplayName(data.displayName || data.name || 'Doctor'),
          departmentId: data.departmentId || departmentId,
          departmentName: data.departmentName || departmentName || 'General Medicine',
          aliases: Array.isArray(data.aliases) ? data.aliases : [],
          room: data.room || '',
          timings: data.timings || ''
        };
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Transliterates Kannada Unicode script (\u0C80-\u0CFF) to approximate Latin phonetics
 * so Kannada spoken doctor names can match Latin Firestore doctor records.
 */
export function transliterateKannadaToLatin(input = '') {
  const vowels = {
    'ಅ': 'a', 'ಆ': 'aa', 'ಇ': 'i', 'ಈ': 'ee', 'ಉ': 'u', 'ಊ': 'oo', 'ಋ': 'ru',
    'ಎ': 'e', 'ಏ': 'e', 'ಐ': 'ai', 'ಒ': 'o', 'ಓ': 'o', 'ಔ': 'au'
  };
  const matras = {
    'ಾ': 'a', 'ಿ': 'i', 'ೀ': 'ee', 'ು': 'u', 'ೂ': 'oo', 'ೃ': 'ru',
    'ೆ': 'e', 'ೇ': 'e', 'ೈ': 'ai', 'ೊ': 'o', 'ೋ': 'o', 'ೌ': 'au'
  };
  const consonants = {
    'ಕ': 'k', 'ಖ': 'kh', 'ಗ': 'g', 'ಘ': 'gh', 'ಙ': 'ng',
    'ಚ': 'ch', 'ಛ': 'chh', 'ಜ': 'j', 'ಝ': 'jh', 'ಞ': 'ny',
    'ಟ': 't', 'ಠ': 'th', 'ಡ': 'd', 'ಢ': 'dh', 'ಣ': 'n',
    'ತ': 't', 'ಥ': 'th', 'ದ': 'd', 'ಧ': 'dh', 'ನ': 'n',
    'ಪ': 'p', 'ಫ': 'f', 'ಬ': 'b', 'ಭ': 'bh', 'ಮ': 'm',
    'ಯ': 'y', 'ರ': 'r', 'ಲ': 'l', 'ವ': 'v', 'ಶ': 'sh',
    'ಷ': 'sh', 'ಸ': 's', 'ಹ': 'h', 'ಳ': 'l', 'ೞ': 'zh'
  };
  const virama = '್';
  const anusvara = 'ಂ';
  const visarga = 'ಃ';

  let out = '';
  const chars = Array.from(String(input || ''));
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    const next = chars[i + 1];
    if (vowels[ch]) {
      out += vowels[ch];
    } else if (consonants[ch]) {
      out += consonants[ch];
      if (next === virama) {
        i++; // suppress inherent 'a'
      } else if (matras[next]) {
        out += matras[next];
        i++;
      } else {
        out += 'a';
      }
    } else if (matras[ch]) {
      out += matras[ch];
    } else if (ch === anusvara) {
      out += 'n';
    } else if (ch === visarga) {
      out += 'h';
    } else if (ch !== virama) {
      out += ch;
    }
  }
  return out;
}

function normalizePhoneticLatin(str = '') {
  return String(str || '')
    .toLowerCase()
    .replace(/g([eiy])/g, 'j$1')
    .replace(/ph/g, 'f')
    .replace(/w/g, 'v')
    .replace(/ee/g, 'i')
    .replace(/oo/g, 'u')
    .replace(/aa/g, 'a')
    .replace(/([a-z])\1+/g, '$1')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function consonantSkeleton(str = '') {
  return normalizePhoneticLatin(str).replace(/[aeiou\s]/g, '');
}

function stripDoctorTitleTokens(str = '') {
  return str
    .replace(/\b(dr|doctor|daktr|daktar)\b/gi, ' ')
    .replace(/(ಡಾಕ್ಟರ್|ಡಾ\.?|ವೈದ್ಯರು|వైద్యుడు|डॉक्टर)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function matchDoctorFromText(text = '', doctors = []) {
  if (!doctors.length) return { matched: null, ambiguous: false, candidates: [] };
  const raw = String(text || '').trim();
  const lower = raw.toLowerCase();

  // 1. Numeric / Ordinal selection ("1", "1 1", "first doctor", "ಒಂದು", "ಮೊದಲ ವೈದ್ಯರು")
  const normalizedDigits = lower
    .replace(/[\u0CE7]/g, '1')
    .replace(/[\u0CE8]/g, '2')
    .replace(/[\u0CE9]/g, '3')
    .replace(/[\u0CEA]/g, '4');

  const repeatedDigitMatch = normalizedDigits.match(/^(\d)(?:[\s,]+\1)*$/);
  if (repeatedDigitMatch) {
    const idx = parseInt(repeatedDigitMatch[1], 10) - 1;
    if (idx >= 0 && idx < doctors.length) {
      return { matched: doctors[idx], ambiguous: false, candidates: [doctors[idx]] };
    }
    return { matched: null, ambiguous: false, candidates: [] };
  }

  const ordinalMap = [
    {
      idx: 0,
      patterns: [
        /^(first|1st|one|doctor\s*1|1st\s+doctor|first\s+doctor)$/i,
        /^(ಮೊದಲ|ಮೊದಲನೇ|ಒಂದು|ಒಂದನೇ)(\s*ವೈದ್ಯರು)?$/
      ]
    },
    {
      idx: 1,
      patterns: [
        /^(second|2nd|two|doctor\s*2|2nd\s+doctor|second\s+doctor)$/i,
        /^(ಎರಡನೇ|ಎರಡು)(\s*ವೈದ್ಯರು)?$/
      ]
    },
    {
      idx: 2,
      patterns: [
        /^(third|3rd|three|doctor\s*3|3rd\s+doctor|third\s+doctor)$/i,
        /^(ಮೂರನೇ|ಮೂರು)(\s*ವೈದ್ಯರು)?$/
      ]
    },
    {
      idx: 3,
      patterns: [
        /^(fourth|4th|four|doctor\s*4|4th\s+doctor|fourth\s+doctor)$/i,
        /^(ನಾಲ್ಕನೇ|ನಾಲ್ಕು)(\s*ವೈದ್ಯರು)?$/
      ]
    }
  ];

  for (const entry of ordinalMap) {
    if (entry.patterns.some((p) => p.test(normalizedDigits))) {
      if (entry.idx < doctors.length) {
        return { matched: doctors[entry.idx], ambiguous: false, candidates: [doctors[entry.idx]] };
      }
      return { matched: null, ambiguous: false, candidates: [] };
    }
  }

  // 2. Name, Kannada alias & phonetic matching against actual Firestore doctor records
  const strippedRaw = stripDoctorTitleTokens(raw);
  if (!strippedRaw) {
    return { matched: null, ambiguous: doctors.length > 1, candidates: doctors };
  }

  const transliterated = /[\u0C80-\u0CFF]/.test(strippedRaw)
    ? transliterateKannadaToLatin(strippedRaw)
    : strippedRaw;

  const queryLatin = normalizePhoneticLatin(
    transliterated
      .replace(/\b(on|van|wan)\b/g, 'one')
      .replace(/\btu\b/g, 'two')
      .replace(/\btri\b/g, 'three')
  );
  const queryTokens = queryLatin.split(' ').filter((w) => w.length >= 2);
  const querySkel = consonantSkeleton(queryLatin);

  const scored = [];
  for (const doc of doctors) {
    const candidateNames = [doc.doctorName, ...(doc.aliases || [])].filter(Boolean);
    let bestScore = 0;

    for (const cName of candidateNames) {
      const cClean = stripDoctorTitleTokens(
        /[\u0C80-\u0CFF]/.test(cName) ? transliterateKannadaToLatin(cName) : cName
      );
      const cLatin = normalizePhoneticLatin(cClean);
      if (!cLatin) continue;

      if (cLatin === queryLatin) {
        bestScore = Math.max(bestScore, 100);
        continue;
      }

      const cTokens = cLatin.split(' ').filter((w) => w.length >= 2);
      const matchedTokens = queryTokens.filter((qt) =>
        cTokens.some(
          (ct) =>
            ct === qt ||
            (qt.length >= 3 && (ct.startsWith(qt) || qt.startsWith(ct))) ||
            (qt.length >= 3 && consonantSkeleton(ct) === consonantSkeleton(qt))
        )
      );

      if (matchedTokens.length > 0) {
        // Score higher when all query tokens match and cover more of the doctor name
        const coverage = matchedTokens.length / Math.max(1, cTokens.length);
        const queryCoverage = matchedTokens.length / Math.max(1, queryTokens.length);
        if (queryCoverage >= 0.5) {
          bestScore = Math.max(bestScore, Math.round(50 + coverage * 40));
        }
      }

      // Whole-string consonant skeleton fallback for single-word Kannada names (e.g., "ಪವನ್" -> "pavan")
      const cSkel = consonantSkeleton(cLatin);
      if (querySkel.length >= 3 && (cSkel === querySkel || cTokens.some((ct) => consonantSkeleton(ct) === querySkel))) {
        bestScore = Math.max(bestScore, 75);
      }
    }

    if (bestScore > 0) {
      scored.push({ doc, score: bestScore });
    }
  }

  if (scored.length === 0) {
    return { matched: null, ambiguous: false, candidates: [] };
  }

  scored.sort((a, b) => b.score - a.score);
  const topScore = scored[0].score;
  const topCandidates = scored.filter((s) => s.score === topScore).map((s) => s.doc);

  if (topCandidates.length === 1) {
    return { matched: topCandidates[0], ambiguous: false, candidates: topCandidates };
  }

  // Never guess when multiple doctors match ambiguously
  return { matched: null, ambiguous: true, candidates: topCandidates };
}

export function parseDateFromText(text = '', baseDateStr = getHospitalTodayStr()) {
  const lower = String(text || '').toLowerCase();

  let timeOfDayPreference = null;
  if (/\b(morning|am)\b/i.test(lower) || /(ಬೆಳಿಗ್ಗೆ|ಬೆಳಗ್ಗೆ)/.test(text)) {
    timeOfDayPreference = 'morning';
  } else if (/\b(afternoon)\b/i.test(lower) || /(ಮಧ್ಯಾಹ್ನ)/.test(text)) {
    timeOfDayPreference = 'afternoon';
  } else if (/\b(evening|pm)\b/i.test(lower) || /(ಸಂಜೆ)/.test(text)) {
    timeOfDayPreference = 'evening';
  }

  if (/\bday after tomorrow\b/i.test(lower) || /(ನಾಡಿದ್ದು)/.test(text)) {
    return { date: dayjs(baseDateStr).add(2, 'day').format('YYYY-MM-DD'), timeOfDayPreference };
  }
  if (/\btomorrow\b/i.test(lower) || /(ನಾಳೆ)/.test(text)) {
    return { date: dayjs(baseDateStr).add(1, 'day').format('YYYY-MM-DD'), timeOfDayPreference };
  }
  if (/\btoday\b/i.test(lower) || /(ಇಂದು|ಈಗ)/.test(text)) {
    return { date: baseDateStr, timeOfDayPreference };
  }

  const isoMatch = lower.match(/\b(20\d{2}-\d{2}-\d{2})\b/);
  if (isoMatch) {
    return { date: isoMatch[1], timeOfDayPreference };
  }

  const dmyMatch = lower.match(/\b(\d{1,2})[\/\-](\d{1,2})[\/\-](20\d{2})\b/);
  if (dmyMatch) {
    const [, d, m, y] = dmyMatch;
    const candidate = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    if (dayjs(candidate).isValid()) {
      return { date: candidate, timeOfDayPreference };
    }
  }

  const months = {
    jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4,
    may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8,
    sep: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12
  };
  const monthRegex = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(${Object.keys(months).join('|')})\\b|\\b(${Object.keys(months).join('|')})\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b`, 'i');
  const mMatch = lower.match(monthRegex);
  if (mMatch) {
    const dayNum = parseInt(mMatch[1] || mMatch[4], 10);
    const monName = (mMatch[2] || mMatch[3]).toLowerCase();
    const monNum = months[monName];
    const yearNum = dayjs(baseDateStr).year();
    const candidate = `${yearNum}-${String(monNum).padStart(2, '0')}-${String(dayNum).padStart(2, '0')}`;
    if (dayjs(candidate).isValid()) {
      return { date: candidate, timeOfDayPreference };
    }
  }

  return { date: null, timeOfDayPreference };
}

export async function fetchAvailableSlotsForDoctorDate(db, doctorId, dateStr) {
  const todayStr = getHospitalTodayStr();
  const nowHHmm = getHospitalTimeStr();

  try {
    const snap = await db.collection('slots')
      .where('doctorId', '==', doctorId)
      .where('date', '==', dateStr)
      .where('status', '==', 'free')
      .get();

    let slots = snap.docs.map((d) => {
      const data = d.data();
      const rawTime = data.startAt || data.startTime || data.time || '';
      return {
        slotId: d.id,
        timeSlot: rawTime,
        displayTime: formatSlotTimeDisplay(rawTime)
      };
    }).filter((s) => Boolean(s.timeSlot));

    if (dateStr === todayStr) {
      slots = slots.filter((s) => s.timeSlot > nowHHmm);
    }

    slots.sort((a, b) => a.timeSlot.localeCompare(b.timeSlot));
    return slots;
  } catch {
    return [];
  }
}

export function matchSlotFromText(text = '', availableSlots = []) {
  if (!availableSlots.length) return null;
  const lower = String(text || '').toLowerCase().trim();

  if (/\b(first|1st)\b/i.test(lower) || /^1$/.test(lower) || /(ಮೊದಲ|೧)/.test(text)) {
    return { matched: availableSlots[0], requestedTime24: availableSlots[0].timeSlot };
  }
  if (/\b(second|2nd)\b/i.test(lower) || /^2$/.test(lower) || /(ಎರಡನೇ|೨)/.test(text)) {
    return availableSlots[1] ? { matched: availableSlots[1], requestedTime24: availableSlots[1].timeSlot } : null;
  }
  if (/\b(third|3rd)\b/i.test(lower) || /^3$/.test(lower) || /(ಮೂರನೇ|೩)/.test(text)) {
    return availableSlots[2] ? { matched: availableSlots[2], requestedTime24: availableSlots[2].timeSlot } : null;
  }

  // Extract explicit time like "10 AM", "10:30 AM", "2:30 PM", "at 10", "ಬೆಳಿಗ್ಗೆ 10"
  const hasTimeDigits = /\d{1,2}(?::\d{2})?/.test(lower);
  if (!hasTimeDigits) return null;

  const normalizedInput = text
    .replace(/ಬೆಳಿಗ್ಗೆ|ಬೆಳಗ್ಗೆ/g, 'AM')
    .replace(/ಮಧ್ಯಾಹ್ನ|ಸಂಜೆ/g, 'PM');

  const parsed = normalizeTo24HourTime(normalizedInput);
  if (!parsed || !parsed.time24) return null;

  const exact = availableSlots.find((s) => s.timeSlot === parsed.time24);
  if (exact) return { matched: exact, requestedTime24: parsed.time24 };

  // Also match hour-only if user said "10 AM" and slot is "10:00" or "10:30"
  if (!/:\d{2}/.test(lower)) {
    const reqHourPrefix = `${String(parsed.hours).padStart(2, '0')}:`;
    const hourMatch = availableSlots.find((s) => s.timeSlot.startsWith(reqHourPrefix));
    if (hourMatch) return { matched: hourMatch, requestedTime24: parsed.time24 };
  }

  return { matched: null, requestedTime24: parsed.time24, outsideOpd: parsed.hours < 8 || parsed.hours >= 17 };
}

function looksLikeSymptomDescription(text = '') {
  const lower = String(text || '').toLowerCase();
  return (
    /(fever|cold|cough|pain|headache|migraine|skin|rash|itch|acne|chest|stomach|vomit|nausea|dizz|dental|tooth|gum|eye|vision|blur|ear|nose|sinus|throat|heart|palpitation|bp|sugar|diabetes|thyroid|infection|allergy|injury|fracture|joint|knee|back|child|baby|pregnan|period|ache|breath|weakness|sore|swelling|burn|flu)/i.test(lower) ||
    /(ಜ್ವರ|ಶೀತ|ಕೆಮ್ಮು|ನೋವು|ತಲೆನೋವು|ಚರ್ಮ|ತುರಿಕೆ|ವಾಂತಿ|ಹೊಟ್ಟೆ|ಹೃದಯ|ಕಣ್ಣು|ಕಿವಿ|ಗಂಟಲು|ಹಲ್ಲು|ಮೂಳೆ|ಮಕ್ಕಳ|జ్వరం|దగ్గు|నొప్పి|తలనొప్పి|बुखार|खांसी|दर्द|जुकाम|காய்ச்சல்|வலி|இருமல்)/.test(text)
  );
}

function isNonBookingInfoQuery(text = '') {
  const lower = String(text || '').toLowerCase();
  return (
    /\b(token status|current token|my token|wait time|queue status|my queue|my prescription|prescriptions|active prescription|medicine reminder|medicine schedule|scheduled medicine|reminders|follow-up|follow up|followup|hospital info|emergency services|what departments|doctor timings|opd timings|my appointments)\b/i.test(lower) ||
    /(ಟೋಕನ್ ಸ್ಥಿತಿ|ಕಾಯುವ ಸಮಯ|ಪ್ರಿಸ್ಕ್ರಿಪ್ಷನ್|ಔಷಧಿ ವೇಳಾಪಟ್ಟಿ|ವೈದ್ಯರ ಸಮಯ|టోకెన్ స్థితి|వేచి ఉండే సమయం|ప్రిస్క్రిప్షన్|మందుల|टोकन स्थिति|प्रिस्क्रिप्शन|दवा|டோக்கன் நிலை|மருந்து)/.test(text)
  );
}

/**
 * Process a single conversational booking turn and persist updated state.
 * Returns null if the message does not belong to an active or new booking workflow.
 */
export async function handleVoiceBookingTurn({
  userId,
  patientHealthId,
  message,
  langCode = 'en-IN',
  confirmedFlag = null,
  confirmTokenFromReq = null,
  executeCreateAppointment = null,
  dbOverride = null
}) {
  const db = dbOverride || assertDbConnected();
  const cleanMsg = String(message || '').trim();
  if (!cleanMsg) return null;

  // Never trap info queries (token status, wait time, prescriptions, reminders, timings) inside booking workflow
  if (isNonBookingInfoQuery(cleanMsg) && !isBookingStartIntent(cleanMsg)) {
    return null;
  }

  let state = await getBookingState(userId, db);

  // If no active booking state, check whether this message initiates booking
  if (!state || state.stage === 'COMPLETED') {
    if (!isBookingStartIntent(cleanMsg) && !looksLikeSymptomDescription(cleanMsg)) {
      return null;
    }
    state = createInitialBookingState(langCode);
  } else {
    state.language = langCode;
  }

  // Handle explicit workflow cancellation at any step
  if (isCancelBooking(cleanMsg) || confirmedFlag === false) {
    if (state.confirmToken) {
      consumeConfirmToken(state.confirmToken);
    }
    await clearBookingState(userId, db);
    return {
      handled: true,
      actionCancelled: true,
      message: t(langCode, {
        en: 'Appointment booking has been cancelled. How else may I help you today?',
        kn: 'ಅಪಾಯಿಂಟ್‌ಮೆಟ್ ಬುಕಿಂಗ್ ರದ್ದುಗೊಳಿಸಲಾಗಿದೆ. ನಾನು ನಿಮಗೆ ಇನ್ನೇನು ಸಹಾಯ ಮಾಡಲಿ?',
        te: 'అపాయింట్‌మెంట్ బుకింగ్ రద్దు చేయబడింది. నేను మీకు ఇంకేమైనా సహాయం చేయవచ్చా?',
        hi: 'अपॉइंटमेंट बुकिंग रद्द कर दी गई है। मैं आपकी और क्या मदद कर सकता हूँ?',
        ta: 'அப்பாயிண்ட்மெண்ட் முன்பதிவு ரத்து செய்யப்பட்டது. வேறு எப்படி உதவ முடியும்?'
      })
    };
  }

  // Handle change requests across stages
  const changeReq = detectChangeRequest(cleanMsg);
  if (changeReq === 'CHANGE_DEPARTMENT') {
    const depts = await fetchHospitalDepartments(db);
    state.stage = 'CONFIRM_DEPARTMENT';
    state.selectedDepartment = null;
    state.selectedDoctor = null;
    state.selectedDate = null;
    state.selectedTimeSlot = null;
    state.confirmToken = null;
    await saveBookingState(userId, state, db);
    const deptNames = depts.map((d) => d.name).join(', ');
    return {
      handled: true,
      bookingState: state,
      message: t(langCode, {
        en: `Sure! Available departments are: ${deptNames}. Which department would you prefer?`,
        kn: `ಖಂಡಿತ! ಲಭ್ಯವಿರುವ ವಿಭಾಗಗಳು: ${deptNames}. ನೀವು ಯಾವ ವಿಭಾಗವನ್ನು ಆಯ್ಕೆ ಮಾಡಲು ಬಯಸುತ್ತೀರಿ?`,
        te: `తప్పకుండా! అందుబాటులో ఉన్న విభాగాలు: ${deptNames}. మీరు ఏ విభాగాన్ని కోరుకుంటున్నారు?`,
        hi: `बिल्कुल! उपलब्ध विभाग हैं: ${deptNames}। आप कौन सा विभाग चुनना चाहेंगे?`,
        ta: `நிச்சயமாக! கிடைக்கும் துறைகள்: ${deptNames}. எந்தத் துறையை விரும்புகிறீர்கள்?`
      })
    };
  }

  if (changeReq === 'CHANGE_DOCTOR' && state.selectedDepartment) {
    const doctors = await fetchActiveDoctorsForDepartment(db, state.selectedDepartment.id, state.selectedDepartment.name);
    state.availableDoctors = doctors;
    state.selectedDoctor = null;
    state.selectedDate = null;
    state.selectedTimeSlot = null;
    state.confirmToken = null;
    state.stage = 'SELECT_DOCTOR';
    await saveBookingState(userId, state, db);
    if (doctors.length === 0) {
      state.stage = 'CONFIRM_DEPARTMENT';
      await saveBookingState(userId, state, db);
      return {
        handled: true,
        bookingState: state,
        message: t(langCode, {
          en: `Sorry, no active doctors are currently available in ${state.selectedDepartment.name}. Would you like to choose another department?`,
          kn: `ಕ್ಷಮಿಸಿ, ಸದ್ಯಕ್ಕೆ ${state.selectedDepartment.name} ವಿಭಾಗದಲ್ಲಿ ಸಕ್ರಿಯ ವೈದ್ಯರು ಲಭ್ಯವಿಲ್ಲ. ಬೇರೆ ವಿಭಾಗವನ್ನು ಆಯ್ಕೆ ಮಾಡಲು ಬಯಸುವಿರಾ?`
        })
      };
    }
    const listStr = doctors.map((d, i) => `${i + 1}. ${d.doctorName}`).join(', ');
    return {
      handled: true,
      bookingState: state,
      message: t(langCode, {
        en: `Here are the available doctors in ${state.selectedDepartment.name}: ${listStr}. Which doctor would you prefer?`,
        kn: `${state.selectedDepartment.name} ವಿಭಾಗದಲ್ಲಿ ಲಭ್ಯವಿರುವ ವೈದ್ಯರು: ${listStr}. ನೀವು ಯಾವ ವೈದ್ಯರನ್ನು ಆಯ್ಕೆ ಮಾಡುತ್ತೀರಿ?`
      })
    };
  }

  if (changeReq === 'CHANGE_DATE' && state.selectedDoctor) {
    state.selectedDate = null;
    state.selectedTimeSlot = null;
    state.availableSlots = [];
    state.confirmToken = null;
    state.stage = 'SELECT_DATE';
    await saveBookingState(userId, state, db);
    return {
      handled: true,
      bookingState: state,
      message: t(langCode, {
        en: `Sure! Which date would you like for your appointment with ${state.selectedDoctor.doctorName}? (For example: today, tomorrow, or YYYY-MM-DD)`,
        kn: `ಖಂಡಿತ! ${state.selectedDoctor.doctorName} ಅವರೊಂದಿಗೆ ಯಾವ ದಿನಾಂಕಕ್ಕೆ ಅಪಾಯಿಂಟ್‌ಮೆಂಟ್ ಬೇಕು? (ಉದಾ: ಇಂದು, ನಾಳೆ, ಅಥವಾ ದಿನಾಂಕ ತಿಳಿಸಿ)`
      })
    };
  }

  if (changeReq === 'CHANGE_SLOT' && state.selectedDoctor && state.selectedDate) {
    const slots = await fetchAvailableSlotsForDoctorDate(db, state.selectedDoctor.doctorId, state.selectedDate);
    state.availableSlots = slots;
    state.selectedTimeSlot = null;
    state.confirmToken = null;
    state.stage = 'SELECT_SLOT';
    await saveBookingState(userId, state, db);
    const slotText = slots.map((s) => s.displayTime).join(', ');
    return {
      handled: true,
      bookingState: state,
      message: t(langCode, {
        en: slots.length > 0
          ? `Available slots on ${state.selectedDate} with ${state.selectedDoctor.doctorName}: ${slotText}. Which time slot would you prefer?`
          : `No slots remain on ${state.selectedDate}. Would you like to choose another date?`,
        kn: slots.length > 0
          ? `${state.selectedDate} ರಂದು ${state.selectedDoctor.doctorName} ಅವರ ಲಭ್ಯವಿರುವ ಸಮಯಗಳು: ${slotText}. ಯಾವ ಸಮಯವನ್ನು ಆಯ್ಕೆ ಮಾಡುತ್ತೀರಿ?`
          : `${state.selectedDate} ರಂದು ಯಾವುದೇ ಸ್ಲಾಟ್‌ಗಳು ಲಭ್ಯವಿಲ್ಲ. ಬೇರೆ ದಿನಾಂಕವನ್ನು ಆಯ್ಕೆ ಮಾಡಲು ಬಯಸುವಿರಾ?`
      })
    };
  }

  const departments = await fetchHospitalDepartments(db);

  // STAGE 1: ASK_SYMPTOMS
  if (state.stage === 'ASK_SYMPTOMS') {
    const directDept = matchDepartmentFromText(cleanMsg, departments);
    if (directDept) {
      return await advanceWithSelectedDepartment(state, directDept, userId, langCode, db);
    }

    const isNonSymptomFiller = /^(call|ok|okay|hi|hello|hey|yes|no|stop|help|thanks|thank you)$/i.test(cleanMsg);
    if (!isNonSymptomFiller && (looksLikeSymptomDescription(cleanMsg) || (!isBookingStartIntent(cleanMsg) && cleanMsg.split(/\s+/).length >= 2))) {
      state.symptoms = cleanMsg;
      const routing = routeComplaintToDepartment(cleanMsg, {}, getLangKey(langCode));
      if (routing?.isEmergency) {
        await clearBookingState(userId, db);
        return { handled: true, isEmergency: true, message: routing.message };
      }
      const recDept = routing?.recommendedDepartment || { id: 'dept-gen', name: 'General Medicine' };
      state.recommendedDepartment = { id: recDept.id, name: recDept.name };
      state.stage = 'CONFIRM_DEPARTMENT';
      await saveBookingState(userId, state, db);

      return {
        handled: true,
        bookingState: state,
        message: t(langCode, {
          en: `${recDept.name} may be suitable for your symptoms. Would you like to see a ${recDept.name} doctor?`,
          kn: `ನಿಮ್ಮ ರೋಗಲಕ್ಷಣಗಳಿಗೆ ${recDept.name} ವಿಭಾಗವು ಸೂಕ್ತವಾಗಿರಬಹುದು. ನೀವು ${recDept.name} ವೈದ್ಯರನ್ನು ಭೇಟಿ ಮಾಡಲು ಬಯಸುವಿರಾ?`,
          te: `మీ లక్షణాలకు ${recDept.name} విభాగం సరైనది కావచ్చు. మీరు ${recDept.name} వైద్యుడిని సంప్రదించాలనుకుంటున్నారా?`,
          hi: `आपके लक्षणों के लिए ${recDept.name} विभाग उपयुक्त हो सकता है। क्या आप ${recDept.name} के डॉक्टर से मिलना चाहेंगे?`,
          ta: `உங்கள் அறிகுறிகளுக்கு ${recDept.name} துறை பொருத்தமாக இருக்கலாம். ${recDept.name} மருத்துவரை சந்திக்க விரும்புகிறீர்களா?`
        })
      };
    }

    // Just started booking -> ask for symptoms or preferred department
    await saveBookingState(userId, state, db);
    return {
      handled: true,
      bookingState: state,
      message: t(langCode, {
        en: 'Sure! What symptoms are you experiencing, or which department would you like to visit?',
        kn: 'ಖಂಡಿತ! ನಿಮಗೆ ಯಾವ ರೋಗಲಕ್ಷಣಗಳಿವೆ, ಅಥವಾ ಯಾವ ವಿಭಾಗದ ವೈದ್ಯರನ್ನು ಭೇಟಿ ಮಾಡಲು ಬಯಸುತ್ತೀರಿ?',
        te: 'తప్పకుండా! మీకు ఏ లక్షణాలు ఉన్నాయి, లేదా ఏ విభాగాన్ని సందర్శించాలనుకుంటున్నారు?',
        hi: 'बिल्कुल! आपको क्या लक्षण हैं, या आप किस विभाग में दिखाना चाहते हैं?',
        ta: 'நிச்சயமாக! உங்களுக்கு என்ன அறிகுறிகள் உள்ளன, அல்லது எந்தத் துறையைப் பார்க்க விரும்புகிறீர்கள்?'
      })
    };
  }

  // STAGE 2: CONFIRM_DEPARTMENT
  if (state.stage === 'CONFIRM_DEPARTMENT') {
    const explicitDept = matchDepartmentFromText(cleanMsg, departments);
    if (explicitDept) {
      return await advanceWithSelectedDepartment(state, explicitDept, userId, langCode, db);
    }

    if (isAffirmative(cleanMsg) && state.recommendedDepartment) {
      return await advanceWithSelectedDepartment(state, state.recommendedDepartment, userId, langCode, db);
    }

    if (isNegative(cleanMsg)) {
      const deptNames = departments.map((d) => d.name).join(', ');
      return {
        handled: true,
        bookingState: state,
        message: t(langCode, {
          en: `No problem. Available departments are: ${deptNames}. Which department would you like?`,
          kn: `ತೊಂದರೆಯಿಲ್ಲ. ಲಭ್ಯವಿರುವ ವಿಭಾಗಗಳು: ${deptNames}. ನೀವು ಯಾವ ವಿಭಾಗವನ್ನು ಆಯ್ಕೆ ಮಾಡಲು ಬಯಸುತ್ತೀರಿ?`
        })
      };
    }

    const recName = state.recommendedDepartment?.name || 'General Medicine';
    return {
      handled: true,
      bookingState: state,
      message: t(langCode, {
        en: `Please confirm if you would like ${recName}, or tell me another department name.`,
        kn: `ದಯವಿಟ್ಟು ${recName} ವಿಭಾಗವನ್ನು ದೃಢೀಕರಿಸಿ ಅಥವಾ ಬೇರೆ ವಿಭಾಗದ ಹೆಸರನ್ನು ತಿಳಿಸಿ.`
      })
    };
  }

  // STAGE 3: SELECT_DOCTOR
  if (state.stage === 'SELECT_DOCTOR') {
    const docMatch = matchDoctorFromText(cleanMsg, state.availableDoctors || []);
    if (docMatch.ambiguous && docMatch.candidates.length > 1) {
      const candStr = docMatch.candidates.map((d, i) => `${i + 1}. ${d.doctorName}`).join(', ');
      return {
        handled: true,
        bookingState: state,
        message: t(langCode, {
          en: `Multiple doctors match that name: ${candStr}. Please clarify which doctor you prefer (for example, say "1" or the full name).`,
          kn: `ಈ ಹೆಸರಿಗೆ ಒಂದಕ್ಕಿಂತ ಹೆಚ್ಚು ವೈದ್ಯರು ಹೊಂದಾಣಿಕೆಯಾಗುತ್ತಾರೆ: ${candStr}. ದಯವಿಟ್ಟು ನೀವು ಯಾವ ವೈದ್ಯರನ್ನು ಬಯಸುತ್ತೀರಿ ಎಂದು ಸ್ಪಷ್ಟಪಡಿಸಿ (ಉದಾ: "1" ಅಥವಾ ಪೂರ್ಣ ಹೆಸರು ಹೇಳಿ).`
        })
      };
    }

    const chosenDoc = docMatch.matched;
    if (!chosenDoc) {
      const listStr = (state.availableDoctors || []).map((d, i) => `${i + 1}. ${d.doctorName}`).join(', ');
      return {
        handled: true,
        bookingState: state,
        message: t(langCode, {
          en: `Please choose one of the available doctors: ${listStr}.`,
          kn: `ದಯವಿಟ್ಟು ಲಭ್ಯವಿರುವ ವೈದ್ಯರಲ್ಲಿ ಒಬ್ಬರನ್ನು ಆಯ್ಕೆಮಾಡಿ: ${listStr}.`
        })
      };
    }

    state.selectedDoctor = chosenDoc;
    state.stage = 'SELECT_DATE';
    await saveBookingState(userId, state, db);

    return {
      handled: true,
      bookingState: state,
      message: t(langCode, {
        en: `Great, I have selected ${chosenDoc.doctorName}. What date would you like to book the appointment for? (e.g., today, tomorrow, or a date)`,
        kn: `ಸರಿ, ${chosenDoc.doctorName} ಅವರನ್ನು ಆಯ್ಕೆ ಮಾಡಲಾಗಿದೆ. ಯಾವ ದಿನಾಂಕಕ್ಕೆ ಅಪಾಯಿಂಟ್‌ಮೆಂಟ್ ಬುಕ್ ಮಾಡಲು ಬಯಸುತ್ತೀರಿ? (ಉದಾ: ಇಂದು, ನಾಳೆ)`
      })
    };
  }

  // STAGE 4: SELECT_DATE
  if (state.stage === 'SELECT_DATE') {
    const { date: parsedDate, timeOfDayPreference } = parseDateFromText(cleanMsg);
    if (!parsedDate) {
      return {
        handled: true,
        bookingState: state,
        message: t(langCode, {
          en: 'Please tell me your preferred date, such as today, tomorrow, or a specific date like 2026-12-05.',
          kn: 'ದಯವಿಟ್ಟು ನಿಮಗೆ ಬೇಕಾದ ದಿನಾಂಕವನ್ನು ತಿಳಿಸಿ, ಉದಾಹರಣೆಗೆ ಇಂದು, ನಾಳೆ ಅಥವಾ ನಿರ್ದಿಷ್ಟ ದಿನಾಂಕ.'
        })
      };
    }

    const todayStr = getHospitalTodayStr();
    if (parsedDate < todayStr) {
      return {
        handled: true,
        bookingState: state,
        message: t(langCode, {
          en: `${parsedDate} is in the past. Please choose today or a future date.`,
          kn: `${parsedDate} ಹಿಂದಿನ ದಿನಾಂಕವಾಗಿದೆ. ದಯವಿಟ್ಟು ಇಂದಿನ ಅಥವಾ ಮುಂದಿನ ದಿನಾಂಕವನ್ನು ಆಯ್ಕೆಮಾಡಿ.`
        })
      };
    }

    const allFreeSlots = await fetchAvailableSlotsForDoctorDate(db, state.selectedDoctor.doctorId, parsedDate);
    if (allFreeSlots.length === 0) {
      return {
        handled: true,
        bookingState: state,
        message: t(langCode, {
          en: `${state.selectedDoctor.doctorName} has no available slots on ${parsedDate}. Please choose another date or say "change doctor".`,
          kn: `${parsedDate} ರಂದು ${state.selectedDoctor.doctorName} ಅವರಿಗೆ ಯಾವುದೇ ಸ್ಲಾಟ್‌ಗಳು ಲಭ್ಯವಿಲ್ಲ. ದಯವಿಟ್ಟು ಬೇರೆ ದಿನಾಂಕವನ್ನು ಆಯ್ಕೆಮಾಡಿ ಅಥವಾ "ಬೇರೆ ವೈದ್ಯರು" ಎಂದು ಹೇಳಿ.`
        })
      };
    }

    let displayedSlots = allFreeSlots;
    if (timeOfDayPreference === 'morning') {
      const morningSlots = allFreeSlots.filter((s) => s.timeSlot < '12:00');
      if (morningSlots.length > 0) displayedSlots = morningSlots;
    } else if (timeOfDayPreference === 'afternoon' || timeOfDayPreference === 'evening') {
      const pmSlots = allFreeSlots.filter((s) => s.timeSlot >= '12:00');
      if (pmSlots.length > 0) displayedSlots = pmSlots;
    }

    state.selectedDate = parsedDate;
    state.timeOfDayPreference = timeOfDayPreference;
    state.availableSlots = allFreeSlots;
    state.stage = 'SELECT_SLOT';
    await saveBookingState(userId, state, db);

    const maxShow = 6;
    const shownSlots = displayedSlots.slice(0, maxShow).map((s) => s.displayTime);
    const remainingCount = displayedSlots.length - shownSlots.length;
    const slotList = remainingCount > 0 ? `${shownSlots.join(', ')} (and ${remainingCount} more)` : shownSlots.join(', ');
    const slotListKn = remainingCount > 0 ? `${shownSlots.join(', ')} (ಮತ್ತು ಇನ್ನೂ ${remainingCount})` : shownSlots.join(', ');
    return {
      handled: true,
      bookingState: state,
      message: t(langCode, {
        en: `Available slots with ${state.selectedDoctor.doctorName} on ${parsedDate}: ${slotList}. Which time slot would you like?`,
        kn: `${parsedDate} ರಂದು ${state.selectedDoctor.doctorName} ಅವರ ಲಭ್ಯವಿರುವ ಸಮಯಗಳು: ${slotListKn}. ನಿಮಗೆ ಯಾವ ಸಮಯ ಬೇಕು?`
      })
    };
  }

  // STAGE 5: SELECT_SLOT
  if (state.stage === 'SELECT_SLOT') {
    // Also allow user to switch date directly if they say "tomorrow" while at slot selection
    const dateRetry = parseDateFromText(cleanMsg);
    if (dateRetry.date && !/\d{1,2}\s*(am|pm|:)/i.test(cleanMsg)) {
      state.stage = 'SELECT_DATE';
      await saveBookingState(userId, state, db);
      return await handleVoiceBookingTurn({ userId, patientHealthId, message: cleanMsg, langCode, dbOverride: db });
    }

    const slotMatch = matchSlotFromText(cleanMsg, state.availableSlots || []);
    if (!slotMatch) {
      const slotList = (state.availableSlots || []).map((s) => s.displayTime).join(', ');
      return {
        handled: true,
        bookingState: state,
        message: t(langCode, {
          en: `Please select one of the available slots: ${slotList}.`,
          kn: `ದಯವಿಟ್ಟು ಲಭ್ಯವಿರುವ ಸಮಯಗಳಲ್ಲಿ ಒಂದನ್ನು ಆಯ್ಕೆಮಾಡಿ: ${slotList}.`
        })
      };
    }

    if (!slotMatch.matched) {
      const reqDisplay = formatSlotTimeDisplay(slotMatch.requestedTime24);
      const slotList = (state.availableSlots || []).map((s) => s.displayTime).join(', ');
      return {
        handled: true,
        bookingState: state,
        message: t(langCode, {
          en: `${reqDisplay} is not available or already booked. Available slots are: ${slotList}. Please choose one of these.`,
          kn: `${reqDisplay} ಲಭ್ಯವಿಲ್ಲ ಅಥವಾ ಈಗಾಗಲೇ ಬುಕ್ ಆಗಿದೆ. ಲಭ್ಯವಿರುವ ಸಮಯಗಳು: ${slotList}. ದಯವಿಟ್ಟು ಇವುಗಳಲ್ಲಿ ಒಂದನ್ನು ಆಯ್ಕೆಮಾಡಿ.`
        })
      };
    }

    // Check overlapping active appointment for patient on selectedDate
    try {
      const apptSnap = await db.collection('appointments')
        .where('patientHealthId', '==', patientHealthId)
        .where('date', '==', state.selectedDate)
        .get();
      const activeStatuses = ['booked', 'confirmed', 'checked_in', 'called', 'in_consultation'];
      const conflict = apptSnap.docs
        .map((d) => ({ id: d.id, ...d.data() }))
        .find((a) => activeStatuses.includes(String(a.status || '').toLowerCase()));

      if (conflict) {
        const conflictTime = formatSlotTimeDisplay(conflict.timeSlot || conflict.time || '');
        state.stage = 'SELECT_DATE';
        await saveBookingState(userId, state, db);
        return {
          handled: true,
          bookingState: state,
          message: t(langCode, {
            en: `You already have an active appointment on ${state.selectedDate} at ${conflictTime} with ${formatDoctorDisplayName(conflict.doctorName || 'Doctor')}. Please choose another date.`,
            kn: `${state.selectedDate} ರಂದು ${conflictTime} ಕ್ಕೆ ನಿಮಗೆ ಈಗಾಗಲೇ ಸಕ್ರಿಯ ಅಪಾಯಿಂಟ್‌ಮೆಂಟ್ ಇದೆ. ದಯವಿಟ್ಟು ಬೇರೆ ದಿನಾಂಕವನ್ನು ಆಯ್ಕೆಮಾಡಿ.`
          })
        };
      }
    } catch {
      // Proceed; transactional createAppointment also enforces conflicts
    }

    state.selectedTimeSlot = slotMatch.matched;
    state.confirmationStatus = 'pending';
    state.stage = 'CONFIRM_BOOKING';

    const confirmToken = storeConfirmToken({
      type: 'BOOKING',
      userId,
      patientHealthId,
      doctorId: state.selectedDoctor.doctorId,
      doctorName: state.selectedDoctor.doctorName,
      departmentId: state.selectedDepartment.id,
      departmentName: state.selectedDepartment.name,
      date: state.selectedDate,
      slotId: slotMatch.matched.slotId,
      timeSlot: slotMatch.matched.timeSlot,
      reasonText: state.symptoms || 'Booked via Voice Assistant'
    });
    state.confirmToken = confirmToken;
    await saveBookingState(userId, state, db);

    const summary = t(langCode, {
      en: `Appointment Summary: ${state.selectedDepartment.name} with ${state.selectedDoctor.doctorName} on ${state.selectedDate} at ${slotMatch.matched.displayTime}${state.symptoms ? ` (Reason: ${state.symptoms})` : ''}. Please confirm if I should book this appointment.`,
      kn: `ಅಪಾಯಿಂಟ್‌ಮೆಂಟ್ ಸಾರಾಂಶ: ${state.selectedDepartment.name} ವಿಭಾಗದ ${state.selectedDoctor.doctorName} ಅವರೊಂದಿಗೆ ${state.selectedDate} ರಂದು ${slotMatch.matched.displayTime} ಕ್ಕೆ${state.symptoms ? ` (ಕಾರಣ: ${state.symptoms})` : ''}. ಈ ಅಪಾಯಿಂಟ್‌ಮೆಂಟ್ ಬುಕ್ ಮಾಡಲು ದಯವಿಟ್ಟು ದೃಢೀಕರಿಸಿ.`,
      te: `అపాయింట్‌మెంట్ సారాంశం: ${state.selectedDepartment.name} విభాగంలో ${state.selectedDoctor.doctorName} గారితో ${state.selectedDate} న ${slotMatch.matched.displayTime} కు. దయచేసి బుక్ చేయడానికి నిర్ధారించండి.`
    });

    return {
      handled: true,
      bookingState: state,
      confirmToken,
      actionPending: {
        action: 'CONFIRM_BOOKING',
        confirmToken,
        summary
      },
      message: summary
    };
  }

  // STAGE 6: CONFIRM_BOOKING
  if (state.stage === 'CONFIRM_BOOKING') {
    const wantsConfirm = confirmedFlag === true || Boolean(confirmTokenFromReq) || isAffirmative(cleanMsg);
    if (!wantsConfirm) {
      return {
        handled: true,
        bookingState: state,
        confirmToken: state.confirmToken,
        actionPending: state.confirmToken
          ? { action: 'CONFIRM_BOOKING', confirmToken: state.confirmToken, summary: 'Confirm appointment booking?' }
          : null,
        message: t(langCode, {
          en: `Please say "Yes, confirm" to book your appointment with ${state.selectedDoctor.doctorName} on ${state.selectedDate} at ${state.selectedTimeSlot.displayTime}, or say "Cancel" to stop.`,
          kn: `${state.selectedDate} ರಂದು ${state.selectedTimeSlot.displayTime} ಕ್ಕೆ ${state.selectedDoctor.doctorName} ಅವರೊಂದಿಗೆ ಅಪಾಯಿಂಟ್‌ಮೆಂಟ್ ದೃಢೀಕರಿಸಲು "ಹೌದು" ಎಂದು ಹೇಳಿ, ಅಥವಾ ರದ್ದುಗೊಳಿಸಲು "ರದ್ದುಮಾಡಿ" ಎಂದು ಹೇಳಿ.`
        })
      };
    }

    if (state.confirmToken) {
      consumeConfirmToken(state.confirmToken);
    }

    if (!executeCreateAppointment) {
      return {
        handled: true,
        bookingState: state,
        message: 'Booking executor unavailable.'
      };
    }

    const bookingResult = await executeCreateAppointment({
      patientHealthId,
      doctorId: state.selectedDoctor.doctorId,
      departmentId: state.selectedDepartment.id,
      date: state.selectedDate,
      slotId: state.selectedTimeSlot.slotId,
      timeSlot: state.selectedTimeSlot.timeSlot,
      reasonText: state.symptoms || 'Booked via Voice Assistant'
    });

    if (bookingResult?.success) {
      const apptId = bookingResult?.data?.appointmentId || bookingResult?.appointmentId || bookingResult?.data?.id;
      const tokenNum = bookingResult?.data?.tokenNumber || bookingResult?.tokenNumber || null;
      state.confirmationStatus = 'confirmed';
      state.appointmentId = apptId;
      state.stage = 'COMPLETED';
      await clearBookingState(userId, db);

      return {
        handled: true,
        actionExecuted: 'BOOKING',
        bookingState: state,
        result: bookingResult,
        message: t(langCode, {
          en: `Your appointment is confirmed! Appointment ID: ${apptId}. Doctor: ${state.selectedDoctor.doctorName}, Date: ${state.selectedDate}, Time: ${state.selectedTimeSlot.displayTime}${tokenNum ? `, Token: ${tokenNum}` : ''}.`,
          kn: `ನಿಮ್ಮ ಅಪಾಯಿಂಟ್‌ಮೆಂಟ್ ದೃಢೀಕರಿಸಲ್ಪಟ್ಟಿದೆ! ಅಪಾಯಿಂಟ್‌ಮೆಂಟ್ ಐಡಿ: ${apptId}. ವೈದ್ಯರು: ${state.selectedDoctor.doctorName}, ದಿನಾಂಕ: ${state.selectedDate}, ಸಮಯ: ${state.selectedTimeSlot.displayTime}${tokenNum ? `, ಟೋಕನ್: ${tokenNum}` : ''}.`,
          te: `మీ అపాయింట్‌మెంట్ నిర్ధారించబడింది! అపాయింట్‌మెంట్ ID: ${apptId}. వైద్యుడు: ${state.selectedDoctor.doctorName}, తేదీ: ${state.selectedDate}, సమయం: ${state.selectedTimeSlot.displayTime}.`
        })
      };
    }

    // Slot was taken concurrently -> refresh slots and ask user to choose another
    const refreshedSlots = await fetchAvailableSlotsForDoctorDate(db, state.selectedDoctor.doctorId, state.selectedDate);
    state.availableSlots = refreshedSlots;
    state.selectedTimeSlot = null;
    state.confirmToken = null;
    state.confirmationStatus = 'idle';
    state.stage = refreshedSlots.length > 0 ? 'SELECT_SLOT' : 'SELECT_DATE';
    await saveBookingState(userId, state, db);

    const errReason = bookingResult?.message || 'That slot is no longer available.';
    const nextSlotsText = refreshedSlots.map((s) => s.displayTime).join(', ');
    return {
      handled: true,
      bookingState: state,
      message: t(langCode, {
        en: refreshedSlots.length > 0
          ? `${errReason} Available slots now: ${nextSlotsText}. Which time slot would you prefer?`
          : `${errReason} No other slots are available on ${state.selectedDate}. Please choose another date.`,
        kn: refreshedSlots.length > 0
          ? `${errReason} ಈಗ ಲಭ್ಯವಿರುವ ಸಮಯಗಳು: ${nextSlotsText}. ಯಾವ ಸಮಯವನ್ನು ಆಯ್ಕೆ ಮಾಡುತ್ತೀರಿ?`
          : `${errReason} ${state.selectedDate} ರಂದು ಬೇರೆ ಸ್ಲಾಟ್‌ಗಳು ಲಭ್ಯವಿಲ್ಲ. ದಯವಿಟ್ಟು ಬೇರೆ ದಿನಾಂಕವನ್ನು ಆಯ್ಕೆಮಾಡಿ.`
      })
    };
  }

  return null;
}

async function advanceWithSelectedDepartment(state, dept, userId, langCode, db) {
  const doctors = await fetchActiveDoctorsForDepartment(db, dept.id, dept.name);
  state.selectedDepartment = { id: dept.id, name: dept.name };
  state.availableDoctors = doctors;

  if (doctors.length === 0) {
    state.stage = 'CONFIRM_DEPARTMENT';
    await saveBookingState(userId, state, db);
    return {
      handled: true,
      bookingState: state,
      message: t(langCode, {
        en: `No active doctors are currently available in ${dept.name}. Would you like to choose another department?`,
        kn: `ಸದ್ಯಕ್ಕೆ ${dept.name} ವಿಭಾಗದಲ್ಲಿ ಯಾವುದೇ ಸಕ್ರಿಯ ವೈದ್ಯರು ಲಭ್ಯವಿಲ್ಲ. ಬೇರೆ ವಿಭಾಗವನ್ನು ಆಯ್ಕೆ ಮಾಡಲು ಬಯಸುವಿರಾ?`
      })
    };
  }

  state.stage = 'SELECT_DOCTOR';
  await saveBookingState(userId, state, db);

  const listStr = doctors.map((d, i) => `${i + 1}. ${d.doctorName}`).join(', ');
  return {
    handled: true,
    bookingState: state,
    message: t(langCode, {
      en: `These doctors are available in ${dept.name}: ${listStr}. Which doctor would you prefer?`,
      kn: `${dept.name} ವಿಭಾಗದಲ್ಲಿ ಈ ವೈದ್ಯರು ಲಭ್ಯವಿದ್ದಾರೆ: ${listStr}. ನೀವು ಯಾವ ವೈದ್ಯರನ್ನು ಆಯ್ಕೆ ಮಾಡಲು ಬಯಸುತ್ತೀರಿ?`,
      te: `${dept.name} విభాగంలో ఈ వైద్యులు అందుబాటులో ఉన్నారు: ${listStr}. మీరు ఏ వైద్యుడిని కోరుకుంటున్నారు?`,
      hi: `${dept.name} विभाग में ये डॉक्टर उपलब्ध हैं: ${listStr}। आप किस डॉक्टर से परामर्श लेना चाहेंगे?`,
      ta: `${dept.name} துறையில் இந்த மருத்துவர்கள் உள்ளனர்: ${listStr}. எந்த மருத்துவரை விரும்புகிறீர்கள்?`
    })
  };
}
