import { describe, it, expect, beforeEach, vi } from 'vitest';
import dayjs from 'dayjs';
import {
  handleVoiceBookingTurn,
  getBookingState,
  saveBookingState,
  clearBookingState,
  createInitialBookingState,
  matchDoctorFromText,
  transliterateKannadaToLatin
} from '../src/domain/voiceBookingWorkflow.js';
import { getHospitalTodayStr } from '../src/utils/timezoneDate.js';

function createMockDb({
  departments = [
    { id: 'dept-gen', departmentId: 'dept-gen', name: 'General Medicine' },
    { id: 'dept-derm', departmentId: 'dept-derm', name: 'Dermatology' },
    { id: 'dept-card', departmentId: 'dept-card', name: 'Cardiology' }
  ],
  doctors = [
    { id: 'DOC-001', doctorId: 'DOC-001', displayName: 'Dr. Demo General One', departmentId: 'dept-gen', departmentName: 'General Medicine', active: true },
    { id: 'DOC-002', doctorId: 'DOC-002', displayName: 'Dr. Demo General Two', departmentId: 'dept-gen', departmentName: 'General Medicine', active: true },
    { id: 'DOC-003', doctorId: 'DOC-003', displayName: 'Dr. Skin Care', departmentId: 'dept-derm', departmentName: 'Dermatology', active: true }
  ],
  slots = [],
  appointments = []
} = {}) {
  const states = new Map();

  function buildCollection(name) {
    const filters = [];
    const runFilter = (rows) =>
      rows.filter((r) => filters.every(([field, op, val]) => op === '==' && r[field] === val));

    return {
      where(field, op, val) {
        filters.push([field, op, val]);
        return this;
      },
      async get() {
        let base = [];
        if (name === 'departments') base = departments;
        else if (name === 'doctors') base = doctors;
        else if (name === 'slots') base = slots;
        else if (name === 'appointments') base = appointments;
        else if (name === 'voiceBookingStates') {
          base = Array.from(states.entries()).map(([id, data]) => ({ id, ...data }));
        }
        const matched = runFilter(base);
        return {
          empty: matched.length === 0,
          docs: matched.map((item) => ({
            id: item.id || item.doctorId || item.departmentId,
            data: () => item
          }))
        };
      },
      doc(docId) {
        return {
          async get() {
            if (name === 'voiceBookingStates') {
              const data = states.get(docId);
              return { exists: Boolean(data), data: () => data };
            }
            return { exists: false, data: () => null };
          },
          async set(data) {
            if (name === 'voiceBookingStates') {
              states.set(docId, data);
            }
          },
          async delete() {
            if (name === 'voiceBookingStates') {
              states.delete(docId);
            }
          }
        };
      }
    };
  }

  return {
    collection: (name) => buildCollection(name)
  };
}

describe('Voice Appointment Booking Workflow', () => {
  const todayStr = getHospitalTodayStr();
  const tomorrowStr = dayjs(todayStr).add(1, 'day').format('YYYY-MM-DD');
  const dayAfterStr = dayjs(todayStr).add(2, 'day').format('YYYY-MM-DD');

  const baseSlots = [
    { id: `DOC-001_${tomorrowStr}_0900`, doctorId: 'DOC-001', date: tomorrowStr, startAt: '09:00', status: 'free' },
    { id: `DOC-001_${tomorrowStr}_1000`, doctorId: 'DOC-001', date: tomorrowStr, startAt: '10:00', status: 'free' },
    { id: `DOC-001_${tomorrowStr}_1430`, doctorId: 'DOC-001', date: tomorrowStr, startAt: '14:30', status: 'free' },
    { id: `DOC-002_${tomorrowStr}_1100`, doctorId: 'DOC-002', date: tomorrowStr, startAt: '11:00', status: 'free' },
    { id: `DOC-001_${dayAfterStr}_1030`, doctorId: 'DOC-001', date: dayAfterStr, startAt: '10:30', status: 'free' }
  ];

  beforeEach(async () => {
    const noopDb = createMockDb();
    await clearBookingState('user-en', noopDb);
    await clearBookingState('user-kn', noopDb);
    await clearBookingState('user-edge', noopDb);
  });

  it('completes full English booking conversation from symptoms to confirmation', async () => {
    const db = createMockDb({ slots: baseSlots });
    let createdPayload = null;
    const executor = async (payload) => {
      createdPayload = payload;
      return { success: true, data: { appointmentId: 'APT-2026-101', tokenNumber: 'T-5' } };
    };

    const r1 = await handleVoiceBookingTurn({ userId: 'user-en', patientHealthId: 'SC-1', message: 'Book appointment', langCode: 'en-IN', dbOverride: db });
    expect(r1.bookingState.stage).toBe('ASK_SYMPTOMS');

    const r2 = await handleVoiceBookingTurn({ userId: 'user-en', patientHealthId: 'SC-1', message: 'I have cold, cough and fever', langCode: 'en-IN', dbOverride: db });
    expect(r2.bookingState.stage).toBe('CONFIRM_DEPARTMENT');
    expect(r2.bookingState.recommendedDepartment.name).toBe('General Medicine');

    const r3 = await handleVoiceBookingTurn({ userId: 'user-en', patientHealthId: 'SC-1', message: 'Yes', langCode: 'en-IN', dbOverride: db });
    expect(r3.bookingState.stage).toBe('SELECT_DOCTOR');
    expect(r3.message).toContain('Dr. Demo General One');

    const r4 = await handleVoiceBookingTurn({ userId: 'user-en', patientHealthId: 'SC-1', message: 'First doctor', langCode: 'en-IN', dbOverride: db });
    expect(r4.bookingState.stage).toBe('SELECT_DATE');
    expect(r4.bookingState.selectedDoctor.doctorId).toBe('DOC-001');

    const r5 = await handleVoiceBookingTurn({ userId: 'user-en', patientHealthId: 'SC-1', message: 'Tomorrow morning', langCode: 'en-IN', dbOverride: db });
    expect(r5.bookingState.stage).toBe('SELECT_SLOT');
    expect(r5.bookingState.selectedDate).toBe(tomorrowStr);
    expect(r5.message).toContain('10:00 AM');

    const r6 = await handleVoiceBookingTurn({ userId: 'user-en', patientHealthId: 'SC-1', message: 'At 10 AM', langCode: 'en-IN', dbOverride: db });
    expect(r6.bookingState.stage).toBe('CONFIRM_BOOKING');
    expect(r6.confirmToken).toBeTruthy();
    expect(r6.message).toContain('Dr. Demo General One');

    const r7 = await handleVoiceBookingTurn({
      userId: 'user-en',
      patientHealthId: 'SC-1',
      message: 'Yes, confirm',
      langCode: 'en-IN',
      executeCreateAppointment: executor,
      dbOverride: db
    });
    expect(r7.actionExecuted).toBe('BOOKING');
    expect(r7.message).toContain('APT-2026-101');
    expect(createdPayload.doctorId).toBe('DOC-001');
    expect(createdPayload.date).toBe(tomorrowStr);
    expect(createdPayload.timeSlot).toBe('10:00');
  });

  it('completes full Kannada booking conversation preserving Kannada language', async () => {
    const db = createMockDb({ slots: baseSlots });
    const executor = async () => ({ success: true, data: { appointmentId: 'APT-KN-77', tokenNumber: 'T-9' } });

    const r1 = await handleVoiceBookingTurn({ userId: 'user-kn', patientHealthId: 'SC-2', message: 'ಅಪಾಯಿಂಟ್‌ಮೆಂಟ್ ಬುಕ್ ಮಾಡು', langCode: 'kn-IN', dbOverride: db });
    expect(r1.bookingState.stage).toBe('ASK_SYMPTOMS');
    expect(r1.message).toMatch(/[\u0C80-\u0CFF]/);

    const r2 = await handleVoiceBookingTurn({ userId: 'user-kn', patientHealthId: 'SC-2', message: 'ನನಗೆ ಜ್ವರ ಮತ್ತು ಕೆಮ್ಮು ಇದೆ', langCode: 'kn-IN', dbOverride: db });
    expect(r2.bookingState.stage).toBe('CONFIRM_DEPARTMENT');
    expect(r2.message).toMatch(/[\u0C80-\u0CFF]/);

    const r3 = await handleVoiceBookingTurn({ userId: 'user-kn', patientHealthId: 'SC-2', message: 'ಹೌದು', langCode: 'kn-IN', dbOverride: db });
    expect(r3.bookingState.stage).toBe('SELECT_DOCTOR');
    expect(r3.message).toContain('Dr. Demo General One');

    const r4 = await handleVoiceBookingTurn({ userId: 'user-kn', patientHealthId: 'SC-2', message: 'ಮೊದಲ ವೈದ್ಯರು', langCode: 'kn-IN', dbOverride: db });
    expect(r4.bookingState.stage).toBe('SELECT_DATE');

    const r5 = await handleVoiceBookingTurn({ userId: 'user-kn', patientHealthId: 'SC-2', message: 'ನಾಳೆ', langCode: 'kn-IN', dbOverride: db });
    expect(r5.bookingState.stage).toBe('SELECT_SLOT');

    const r6 = await handleVoiceBookingTurn({ userId: 'user-kn', patientHealthId: 'SC-2', message: 'ಬೆಳಿಗ್ಗೆ 10', langCode: 'kn-IN', dbOverride: db });
    expect(r6.bookingState.stage).toBe('CONFIRM_BOOKING');

    const r7 = await handleVoiceBookingTurn({
      userId: 'user-kn',
      patientHealthId: 'SC-2',
      message: 'ಹೌದು',
      langCode: 'kn-IN',
      executeCreateAppointment: executor,
      dbOverride: db
    });
    expect(r7.actionExecuted).toBe('BOOKING');
    expect(r7.message).toContain('APT-KN-77');
    expect(r7.message).toMatch(/[\u0C80-\u0CFF]/);
  });

  it('handles direct department selection ("Department General")', async () => {
    const db = createMockDb({ slots: baseSlots });
    await handleVoiceBookingTurn({ userId: 'user-edge', patientHealthId: 'SC-3', message: 'Book appointment', langCode: 'en-IN', dbOverride: db });
    const r2 = await handleVoiceBookingTurn({ userId: 'user-edge', patientHealthId: 'SC-3', message: 'Department General', langCode: 'en-IN', dbOverride: db });
    expect(r2.bookingState.stage).toBe('SELECT_DOCTOR');
    expect(r2.bookingState.selectedDepartment.id).toBe('dept-gen');
  });

  it('handles unavailable / already booked slot and re-prompts with free slots', async () => {
    const db = createMockDb({ slots: baseSlots });
    await handleVoiceBookingTurn({ userId: 'user-edge', patientHealthId: 'SC-3', message: 'Book appointment', langCode: 'en-IN', dbOverride: db });
    await handleVoiceBookingTurn({ userId: 'user-edge', patientHealthId: 'SC-3', message: 'General', langCode: 'en-IN', dbOverride: db });
    await handleVoiceBookingTurn({ userId: 'user-edge', patientHealthId: 'SC-3', message: 'First doctor', langCode: 'en-IN', dbOverride: db });
    await handleVoiceBookingTurn({ userId: 'user-edge', patientHealthId: 'SC-3', message: 'Tomorrow', langCode: 'en-IN', dbOverride: db });

    const rSlot = await handleVoiceBookingTurn({ userId: 'user-edge', patientHealthId: 'SC-3', message: 'At 11 AM', langCode: 'en-IN', dbOverride: db });
    expect(rSlot.bookingState.stage).toBe('SELECT_SLOT');
    expect(rSlot.message).toContain('not available or already booked');
    expect(rSlot.message).toContain('09:00 AM');
  });

  it('handles unavailable doctor in department with 0 active doctors', async () => {
    const db = createMockDb({ slots: baseSlots });
    await handleVoiceBookingTurn({ userId: 'user-edge', patientHealthId: 'SC-3', message: 'Book appointment', langCode: 'en-IN', dbOverride: db });
    const r2 = await handleVoiceBookingTurn({ userId: 'user-edge', patientHealthId: 'SC-3', message: 'Cardiology', langCode: 'en-IN', dbOverride: db });
    expect(r2.bookingState.stage).toBe('CONFIRM_DEPARTMENT');
    expect(r2.message).toContain('No active doctors');
  });

  it('allows changing doctor and changing date mid-conversation', async () => {
    const db = createMockDb({ slots: baseSlots });
    await handleVoiceBookingTurn({ userId: 'user-edge', patientHealthId: 'SC-3', message: 'Book appointment', langCode: 'en-IN', dbOverride: db });
    await handleVoiceBookingTurn({ userId: 'user-edge', patientHealthId: 'SC-3', message: 'General', langCode: 'en-IN', dbOverride: db });
    await handleVoiceBookingTurn({ userId: 'user-edge', patientHealthId: 'SC-3', message: 'First doctor', langCode: 'en-IN', dbOverride: db });
    await handleVoiceBookingTurn({ userId: 'user-edge', patientHealthId: 'SC-3', message: 'Tomorrow', langCode: 'en-IN', dbOverride: db });

    const rChangeDate = await handleVoiceBookingTurn({ userId: 'user-edge', patientHealthId: 'SC-3', message: 'Change date', langCode: 'en-IN', dbOverride: db });
    expect(rChangeDate.bookingState.stage).toBe('SELECT_DATE');

    const rNewDate = await handleVoiceBookingTurn({ userId: 'user-edge', patientHealthId: 'SC-3', message: 'Day after tomorrow', langCode: 'en-IN', dbOverride: db });
    expect(rNewDate.bookingState.selectedDate).toBe(dayAfterStr);
    expect(rNewDate.message).toContain('10:30 AM');

    const rChangeDoc = await handleVoiceBookingTurn({ userId: 'user-edge', patientHealthId: 'SC-3', message: 'Show other doctors', langCode: 'en-IN', dbOverride: db });
    expect(rChangeDoc.bookingState.stage).toBe('SELECT_DOCTOR');
    expect(rChangeDoc.message).toContain('Dr. Demo General Two');
  });

  it('cancels booking cleanly and clears persistent state', async () => {
    const db = createMockDb({ slots: baseSlots });
    await handleVoiceBookingTurn({ userId: 'user-edge', patientHealthId: 'SC-3', message: 'Book appointment', langCode: 'en-IN', dbOverride: db });
    const rCancel = await handleVoiceBookingTurn({ userId: 'user-edge', patientHealthId: 'SC-3', message: 'Cancel appointment', langCode: 'en-IN', dbOverride: db });
    expect(rCancel.actionCancelled).toBe(true);
    const remaining = await getBookingState('user-edge', db);
    expect(remaining).toBeNull();
  });

  it('expires stale conversation state after TTL', async () => {
    const db = createMockDb({ slots: baseSlots });
    const staleState = { ...createInitialBookingState('en-IN'), stage: 'SELECT_DATE', updatedAt: Date.now() - 25 * 60 * 1000 };
    await db.collection('voiceBookingStates').doc('user-expired').set(staleState);

    const loaded = await getBookingState('user-expired', db);
    expect(loaded).toBeNull();
  });

  it('handles concurrent slot conflict during confirmation without fabricating success', async () => {
    const db = createMockDb({ slots: baseSlots });
    const failingExecutor = async () => ({ success: false, message: 'Selected slot was just booked by another patient.' });

    await handleVoiceBookingTurn({ userId: 'user-edge', patientHealthId: 'SC-3', message: 'Book appointment', langCode: 'en-IN', dbOverride: db });
    await handleVoiceBookingTurn({ userId: 'user-edge', patientHealthId: 'SC-3', message: 'General', langCode: 'en-IN', dbOverride: db });
    await handleVoiceBookingTurn({ userId: 'user-edge', patientHealthId: 'SC-3', message: 'First doctor', langCode: 'en-IN', dbOverride: db });
    await handleVoiceBookingTurn({ userId: 'user-edge', patientHealthId: 'SC-3', message: 'Tomorrow', langCode: 'en-IN', dbOverride: db });
    await handleVoiceBookingTurn({ userId: 'user-edge', patientHealthId: 'SC-3', message: 'At 10 AM', langCode: 'en-IN', dbOverride: db });

    const rConfirm = await handleVoiceBookingTurn({
      userId: 'user-edge',
      patientHealthId: 'SC-3',
      message: 'Yes',
      langCode: 'en-IN',
      executeCreateAppointment: failingExecutor,
      dbOverride: db
    });
    expect(rConfirm.actionExecuted).toBeUndefined();
    expect(rConfirm.bookingState.stage).toBe('SELECT_SLOT');
    expect(rConfirm.message).toContain('Selected slot was just booked');
  });

  it('supports numeric choices ("1", "1 1", "2 2"), Kannada ordinals, and Kannada phonetic/alias doctor matching', async () => {
    const firestoreDocs = [
      { doctorId: 'DOC-001', doctorName: 'Dr. Demo General One', aliases: [] },
      { doctorId: 'DOC-002', doctorName: 'Dr. Demo General Two', aliases: [] },
      { doctorId: 'DOC-003', doctorName: 'Dr. Pavan Kumar', aliases: ['ಡಾ. ಪವನ್'] }
    ];

    expect(matchDoctorFromText('1', firestoreDocs).matched?.doctorId).toBe('DOC-001');
    expect(matchDoctorFromText('1 1', firestoreDocs).matched?.doctorId).toBe('DOC-001');
    expect(matchDoctorFromText('2 2', firestoreDocs).matched?.doctorId).toBe('DOC-002');
    expect(matchDoctorFromText('ಒಂದು', firestoreDocs).matched?.doctorId).toBe('DOC-001');
    expect(matchDoctorFromText('ಎರಡನೇ ವೈದ್ಯರು', firestoreDocs).matched?.doctorId).toBe('DOC-002');
    expect(matchDoctorFromText('ಡಾ. ಪವನ್', firestoreDocs).matched?.doctorId).toBe('DOC-003');
    expect(matchDoctorFromText('ಪವನ್ ಕುಮಾರ್', firestoreDocs).matched?.doctorId).toBe('DOC-003');
    expect(matchDoctorFromText('ಡೆಮೊ ಜನರಲ್ ಒನ್', firestoreDocs).matched?.doctorId).toBe('DOC-001');
    expect(transliterateKannadaToLatin('ಪವನ್')).toContain('pavan');
  });

  it('never picks an incorrect doctor on ambiguous partial match and asks patient to clarify', async () => {
    const db = createMockDb({ slots: baseSlots });
    await handleVoiceBookingTurn({ userId: 'user-edge', patientHealthId: 'SC-3', message: 'Book appointment', langCode: 'en-IN', dbOverride: db });
    await handleVoiceBookingTurn({ userId: 'user-edge', patientHealthId: 'SC-3', message: 'General', langCode: 'en-IN', dbOverride: db });

    const rAmbig = await handleVoiceBookingTurn({
      userId: 'user-edge',
      patientHealthId: 'SC-3',
      message: 'Demo General',
      langCode: 'en-IN',
      dbOverride: db
    });
    expect(rAmbig.bookingState.stage).toBe('SELECT_DOCTOR');
    expect(rAmbig.bookingState.selectedDoctor).toBeNull();
    expect(rAmbig.message).toContain('Multiple doctors match');
    expect(rAmbig.message).toContain('Dr. Demo General One');
    expect(rAmbig.message).toContain('Dr. Demo General Two');
  });

  it('surfaces SARVAM_NO_CREDITS (HTTP 402) from voiceService instead of generic error', async () => {
    const originalFetch = global.fetch;
    const { default: env } = await import('../src/config/env.js');
    const prevKey = env.SARVAM_API_KEY;
    env.SARVAM_API_KEY = 'test-sarvam-key';

    global.fetch = vi.fn(async () => ({
      ok: false,
      status: 402,
      text: async () => JSON.stringify({ error: { message: 'No credits available' } })
    }));

    try {
      const { transcribeAudio } = await import('../src/services/voiceService.js');
      await expect(transcribeAudio(Buffer.from('0123456789abcdef0123'), { mimeType: 'audio/webm', languageCode: 'kn-IN' }))
        .rejects.toMatchObject({ code: 'SARVAM_NO_CREDITS', statusCode: 402 });
    } finally {
      global.fetch = originalFetch;
      env.SARVAM_API_KEY = prevKey;
    }
  });

  it('does not trap token status or medicine reminder queries inside active booking state', async () => {
    const db = createMockDb({ slots: baseSlots });
    await handleVoiceBookingTurn({ userId: 'user-kn', patientHealthId: 'SC-2', message: 'Book appointment', langCode: 'kn-IN', dbOverride: db });

    const rToken = await handleVoiceBookingTurn({
      userId: 'user-kn',
      patientHealthId: 'SC-2',
      message: 'What is my current token status and wait time?',
      langCode: 'kn-IN',
      dbOverride: db
    });
    expect(rToken).toBeNull();

    const rMed = await handleVoiceBookingTurn({
      userId: 'user-kn',
      patientHealthId: 'SC-2',
      message: 'What are my scheduled medicine reminders?',
      langCode: 'kn-IN',
      dbOverride: db
    });
    expect(rMed).toBeNull();
  });
});
