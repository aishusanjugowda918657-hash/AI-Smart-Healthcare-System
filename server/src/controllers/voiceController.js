/**
 * Multilingual Voice Assistant Controller
 * Manages cloud speech processing (STT & TTS via Sarvam AI) and
 * conversational voice turns integrated with healthcare tools.
 */

import env from '../config/env.js';
import {
  transcribeAudio,
  synthesizeSpeech,
  SUPPORTED_VOICE_LANGUAGES,
  DEFAULT_LANGUAGE,
  DEFAULT_SPEAKER,
  DEFAULT_STT_MODEL,
  DEFAULT_TTS_MODEL,
  ASSISTANT_NAME,
  normalizeLanguageCode,
  isLanguageSupported
} from '../services/voiceService.js';
import { checkEmergencyKeywords, getEmergencyResponse, isHowToProcedureQuery } from '../ai/guards.js';
import { buildChatSystemPrompt } from '../ai/prompts/chat.js';
import { runWithTools } from '../ai/geminiClient.js';
import { PATIENT_CHAT_TOOL_DECLARATIONS, executePatientChatTool, consumeConfirmToken, storeConfirmToken, getConfirmTokenData } from '../ai/tools.js';
import { createAppointment } from './bookingController.js';
import { cancelAppointment } from './appointmentController.js';
import { formatSuccessResponse, formatErrorResponse } from '../utils/errors.js';
import { assertDbConnected } from '../config/firebase.js';
import { searchHelp } from '../domain/helpSearch.js';
import { getHospitalTodayStr, getHospitalTimeStr } from '../utils/timezoneDate.js';
import { computeQueueSnapshot } from '../services/queueService.js';
import {
  resolveConversationLanguage,
  validateAndEnforceResponseLanguage,
  formatDoctorDisplayName
} from '../domain/languageManager.js';
import { routeComplaintToDepartment } from '../domain/departmentRouting.js';
import {
  handleVoiceBookingTurn,
  clearBookingState
} from '../domain/voiceBookingWorkflow.js';

/**
 * GET /api/voice/config
 * Returns public configuration for the voice assistant.
 */
export async function getVoiceConfig(req, res) {
  return res.status(200).json(
    formatSuccessResponse({
      assistantName: ASSISTANT_NAME,
      defaultLanguage: DEFAULT_LANGUAGE,
      defaultSpeaker: DEFAULT_SPEAKER,
      supportedLanguages: SUPPORTED_VOICE_LANGUAGES,
      models: {
        stt: DEFAULT_STT_MODEL,
        tts: DEFAULT_TTS_MODEL
      },
      hasSarvamKey: Boolean(env.SARVAM_API_KEY),
      streamingSupported: true
    })
  );
}

/**
 * POST /api/voice/transcribe
 * Transcribes audio buffer / base64 using Sarvam STT (saaras:v4)
 */
export async function transcribeAudioFile(req, res, next) {
  try {
    let audioBuffer;
    let mimeType = (req.headers['content-type'] || 'audio/wav').split(';')[0].trim().toLowerCase();
    const languageCode = req.query.language || req.body?.language || DEFAULT_LANGUAGE;

    if (req.body?.audioBase64) {
      audioBuffer = Buffer.from(req.body.audioBase64, 'base64');
      mimeType = (req.body.mimeType || 'audio/wav').split(';')[0].trim().toLowerCase();
    } else if (Buffer.isBuffer(req.body)) {
      audioBuffer = req.body;
    } else if (req.file?.buffer) {
      audioBuffer = req.file.buffer;
      mimeType = (req.file.mimetype || mimeType).split(';')[0].trim().toLowerCase();
    } else {
      return res.status(400).json(
        formatErrorResponse('BAD_REQUEST', 'Audio payload (audioBase64 or multipart file) is required.')
      );
    }

    if (audioBuffer.length > 15 * 1024 * 1024) {
      return res.status(413).json(
        formatErrorResponse('PAYLOAD_TOO_LARGE', 'Audio file size exceeds the 15 MB limit.')
      );
    }

    const result = await transcribeAudio(audioBuffer, {
      mimeType,
      languageCode
    });

    return res.status(200).json(formatSuccessResponse(result));
  } catch (error) {
    if (error.code === 'SARVAM_NOT_CONFIGURED') {
      return res.status(503).json(
        formatErrorResponse('SARVAM_NOT_CONFIGURED', 'Voice transcription service is currently unavailable.')
      );
    }
    next(error);
  }
}

/**
 * POST /api/voice/synthesize
 * Synthesizes text into high-quality speech audio using Sarvam TTS (bulbul:v3)
 */
export async function synthesizeAudio(req, res, next) {
  try {
    const { text, language = DEFAULT_LANGUAGE, speaker = DEFAULT_SPEAKER, pace = 1.0 } = req.body;

    if (!text || !text.trim()) {
      return res.status(400).json(
        formatErrorResponse('BAD_REQUEST', 'Text is required for speech synthesis.')
      );
    }

    if (text.length > 2000) {
      return res.status(400).json(
        formatErrorResponse('BAD_REQUEST', 'Text length exceeds the 2000 character limit.')
      );
    }

    const result = await synthesizeSpeech(text, {
      languageCode: language,
      speaker,
      pace
    });

    return res.status(200).json(formatSuccessResponse(result));
  } catch (error) {
    if (error.code === 'SARVAM_NOT_CONFIGURED') {
      return res.status(503).json(
        formatErrorResponse('SARVAM_NOT_CONFIGURED', 'Voice synthesis service is currently unavailable.')
      );
    }
    next(error);
  }
}

/**
 * POST /api/voice/chat
 * Handles an end-to-end voice conversational turn:
 * 1. Transcribes incoming audio if speech was sent.
 * 2. Checks emergency keywords (emergency bypass).
 * 3. Handles conversational confirmation (yes/no) for pending actions.
 * 4. Calls Gemini with healthcare tools.
 * 5. Synthesizes voice audio response.
 */
export async function voiceChat(req, res, next) {
  try {
    let {
      message = '',
      language = DEFAULT_LANGUAGE,
      patientHealthId,
      audioBase64,
      mimeType = 'audio/wav',
      confirmToken,
      confirmed,
      history = []
    } = req.body;

    const { uid } = req.user || {};
    let selectedPatientHealthId = patientHealthId;
    if (!selectedPatientHealthId && uid) {
      try {
        const db = assertDbConnected();
        const patSnap = await db.collection('patients')
          .where('ownerUid', '==', uid)
          .where('relation', '==', 'self')
          .limit(1)
          .get();
        if (!patSnap.empty) {
          selectedPatientHealthId = patSnap.docs[0].data().patientHealthId || patSnap.docs[0].id;
        }
      } catch (_) {}
    }
    if (!selectedPatientHealthId) selectedPatientHealthId = uid;

    const cleanMimeType = (mimeType || 'audio/wav').split(';')[0].trim().toLowerCase();
    let sttLanguage = null;
    let sttConfidence = null;
    let sttProviderError = null;

    // 1. Transcribe audio if speech payload provided without text message
    if (!message.trim() && audioBase64) {
      try {
        const audioBuffer = Buffer.from(audioBase64, 'base64');
        const sttResult = await transcribeAudio(audioBuffer, {
          mimeType: cleanMimeType,
          languageCode: language
        });
        message = sttResult.transcript || '';
        sttLanguage = sttResult.languageCode || null;
        sttConfidence = sttResult.languageProbability ?? null;
      } catch (err) {
        console.warn('[VoiceChat] Transcription error:', err.message);
        sttProviderError = err;
        message = '';
      }
    }

    // 2. Resolve persistent conversation language using Central Language Manager
    const { language: lockedLang, isLocked, reason: langReason } = resolveConversationLanguage({
      message,
      currentLanguage: language,
      sttLanguage,
      sttConfidence,
      isManualSelection: req.body?.isManualSelection === true
    });
    const langCode = lockedLang;
    console.log(`[VoiceChat] Conversation Language locked to: ${langCode} (reason: ${langReason})`);

    if (!message || !message.trim()) {
      if (sttProviderError && ['SARVAM_NO_CREDITS', 'SARVAM_RATE_LIMIT', 'SARVAM_AUTH_ERROR', 'SARVAM_NOT_CONFIGURED'].includes(sttProviderError.code)) {
        const lk = langCode.split('-')[0];
        const providerMsgs = {
          SARVAM_NO_CREDITS: {
            en: 'Cloud speech-to-text is temporarily unavailable because Sarvam AI credits are exhausted (HTTP 402). Please type your message below or enable browser microphone speech recognition.',
            kn: 'Sarvam AI ಕ್ರೆಡಿಟ್ ಮುಗಿದಿರುವುದರಿಂದ ಕ್ಲೌಡ್ ಧ್ವನಿ ಸೇವೆ ತಾತ್ಕಾಲಿಕವಾಗಿ ಲಭ್ಯವಿಲ್ಲ (HTTP 402). ದಯವಿಟ್ಟು ಕೆಳಗೆ ಟೈಪ್ ಮಾಡಿ ಅಥವಾ ಬ್ರೌಸರ್ ಧ್ವನಿ ಗುರುತಿಸುವಿಕೆಯನ್ನು ಬಳಸಿ.',
            te: 'Sarvam AI క్రెడిట్స్ అయిపోయినందున క్లౌడ్ వాయిస్ సేవ తాత్కాలికంగా అందుబాటులో లేదు (HTTP 402). దయచేసి క్రింద టైప్ చేయండి.',
            hi: 'Sarvam AI क्रेडिट समाप्त होने के कारण क्लाउड स्पीच सेवा अस्थायी रूप से उपलब्ध नहीं है (HTTP 402)। कृपया नीचे टाइप करें।',
            ta: 'Sarvam AI கிரெடிட் முடிந்துவிட்டதால் கிளவுட் குரல் சேவை தற்காலிகமாக கிடைக்கவில்லை (HTTP 402). தயவுசெய்து கீழே தட்டச்சு செய்யவும்.'
          },
          SARVAM_RATE_LIMIT: {
            en: 'Cloud speech-to-text is busy (HTTP 429). Please wait a moment or type your message below.',
            kn: 'ಧ್ವನಿ ಸೇವೆ ಸದ್ಯಕ್ಕೆ ಕಾರ್ಯನಿರತವಾಗಿದೆ (HTTP 429). ದಯವಿಟ್ಟು ಸ್ವಲ್ಪ ಸಮಯ ಕಾಯಿರಿ ಅಥವಾ ಕೆಳಗೆ ಟೈಪ್ ಮಾಡಿ.'
          }
        };
        const msgSet = providerMsgs[sttProviderError.code] || providerMsgs.SARVAM_NO_CREDITS;
        const userErrorMsg = msgSet[lk] || msgSet.en || sttProviderError.message;
        return res.status(sttProviderError.statusCode || 502).json(
          formatErrorResponse(sttProviderError.code, userErrorMsg, {
            providerStatus: sttProviderError.providerStatus || sttProviderError.statusCode
          })
        );
      }

      if (audioBase64) {
        const noSpeechMessages = {
          en: "I could not hear any speech clearly. Please tap the microphone and speak again, or type your question.",
          kn: "ನಿಮ್ಮ ಧ್ವನಿ ಸ್ಪಷ್ಟವಾಗಿ ಕೇಳಿಸಲಿಲ್ಲ. ದಯವಿಟ್ಟು ಮೈಕ್ರೊಫೋನ್ ಒತ್ತಿ ಮತ್ತೆ ಮಾತನಾಡಿ.",
          te: "మీ మాటలు స్పష్టంగా వినపడలేదు. దయచేసి మైక్రోఫోన్ నొక్కి మళ్లీ మాట్లాడండి.",
          hi: "आपकी आवाज़ स्पष्ट रूप से सुनाई नहीं दी। कृपया माइक दबाकर फिर से बोलें।",
          ta: "உங்கள் குரல் தெளிவாக கேட்கவில்லை. தயவுசெய்து மைக்ரோஃபோனை அழுத்தி மீண்டும் பேசவும்."
        };
        const langKey = langCode.split('-')[0];
        const noSpeechText = noSpeechMessages[langKey] || noSpeechMessages.en;
        let speechAudio = null;
        if (env.SARVAM_API_KEY) {
          try {
            const synth = await synthesizeSpeech(noSpeechText, { languageCode: langCode });
            speechAudio = synth.audioBase64;
          } catch (_) {}
        }
        return res.status(200).json(
          formatSuccessResponse({
            userMessage: 'Spoken audio message',
            message: noSpeechText,
            audioBase64: speechAudio,
            language: langCode
          })
        );
      }

      return res.status(400).json(
        formatErrorResponse('BAD_REQUEST', 'A spoken voice query or text message is required.')
      );
    }

    // 2. Emergency Keywords Safety Check
    if (checkEmergencyKeywords(message)) {
      await clearBookingState(uid).catch(() => {});
      const emergencyData = getEmergencyResponse(langCode.split('-')[0]);
      let emergencyAudio = null;
      if (env.SARVAM_API_KEY) {
        try {
          const synth = await synthesizeSpeech(emergencyData.message, { languageCode: langCode });
          emergencyAudio = synth.audioBase64;
        } catch (e) {
          console.warn('[VoiceChat] Emergency audio synthesis failed:', e.message);
        }
      }

      return res.status(200).json(
        formatSuccessResponse({
          userMessage: message,
          message: emergencyData.message,
          isEmergency: true,
          audioBase64: emergencyAudio,
          language: langCode
        })
      );
    }

    // 3. Spoken Action Confirmation Check (if client sent a pending confirmToken or user says "confirm" / "yes")
    const lower = message.toLowerCase().trim();
    const pendingData = confirmToken ? getConfirmTokenData(confirmToken) : null;
    const isPendingCancel = pendingData?.type === 'CANCEL';

    const baseAffirmative = [
      'yes', 'yeah', 'yep', 'confirm', 'proceed', 'go ahead', 'sure', 'do it', 'okay', 'ok',
      // Kannada
      'ಸರಿ', 'ಹೌದು', 'ಮಾಡಿ', 'ಖಂಡಿತ',
      // Telugu
      'అవును', 'చేయండి', 'చెయ్యండి', 'సరే', 'ఖచ్చితంగా',
      // Hindi
      'हाँ', 'हां', 'कर दो', 'ज़रूर', 'ठीक है',
      // Tamil
      'சரி', 'ஆம்', 'செய்யவும்'
    ];

    const affirmativeWords = isPendingCancel
      ? [
          ...baseAffirmative,
          'cancel', 'cancel it', 'yes cancel', 'confirm cancel', 'please cancel',
          'క్యాన్సల్ చేయండి', 'క్యాన్సిల్ చేయండి', 'రద్దు చేయండి', 'రద్దు చెయ్యండి', 'క్యాన్సల్', 'రద్దు',
          'ರದ್ದು ಮಾಡಿ', 'ಕ್ಯಾನ್ಸಲ್ ಮಾಡಿ', 'ರದ್ದು', 'ಕ್ಯಾನ್ಸಲ್',
          'रद्द करें', 'रद्द कर दो', 'कैंसिल करें', 'कैंसिल कर दो', 'रद्द', 'कैंसिल',
          'ரத்து செய்', 'ரத்து செய்யவும்'
        ]
      : [
          ...baseAffirmative,
          'book it', 'book', 'ಬುಕ್ ಮಾಡಿ', 'ಬುಕ್', 'బుక్ చేయండి', 'బుక్', 'बुक करें', 'बुक कर दो'
        ];

    const negativeWords = isPendingCancel
      ? ['no', 'stop', 'dont', "don't", 'keep it', "don't cancel", 'dont cancel', 'ಬೇಡ', 'नहीं', 'मत करो', 'வேண்டாம்', 'వద్దు']
      : ['no', 'cancel', 'stop', 'dont', "don't", 'ಬೇಡ', 'ರದ್ದು', 'नहीं', 'வேண்டாம்', 'వద్దు'];

    if (confirmToken) {
      if (confirmed === true || affirmativeWords.some((w) => lower.includes(w))) {
        const tokenData = consumeConfirmToken(confirmToken);
        if (!tokenData) {
          const expiredMsg = 'No pending appointment to confirm. Would you like to book an appointment with a doctor?';
          let audioBase64 = null;
          if (env.SARVAM_API_KEY) {
            try {
              const synth = await synthesizeSpeech(expiredMsg, { languageCode: langCode });
              audioBase64 = synth.audioBase64;
            } catch (_) {}
          }
          return res.status(200).json(
            formatSuccessResponse({
              userMessage: message,
              message: expiredMsg,
              audioBase64,
              language: langCode
            })
          );
        }

        // Execute confirmed action through standard controllers
        if (tokenData.type === 'BOOKING') {
          const db = assertDbConnected();
          const todayStr = getHospitalTodayStr();
          const nowHHmm = getHospitalTimeStr();

          let targetDoctorId = tokenData.doctorId;
          let targetDate = tokenData.date;
          // Protect against past years or past dates
          if (!targetDate || targetDate < todayStr) {
            targetDate = todayStr;
          }
          let targetSlotId = tokenData.slotId;
          let chosenTime = tokenData.timeSlot || '10:00';

          // Resolve doctor if needed
          let resolvedDocName = 'the doctor';
          let canonicalDoctorId = targetDoctorId;
          try {
            const docSnap = await db.collection('doctors').get();
            const docs = docSnap.docs.map(d => ({ id: d.id, ...d.data() }));
            const matchedDoctor = docs.find(d =>
              d.id === targetDoctorId ||
              d.doctorId === targetDoctorId ||
              (targetDoctorId && (d.fullName || d.name || '').toLowerCase().includes(targetDoctorId.toLowerCase().replace(/doc_|_/g, ' ')))
            ) || docs[0];
            if (matchedDoctor) {
              canonicalDoctorId = matchedDoctor.doctorId || matchedDoctor.id;
              targetDoctorId = matchedDoctor.doctorId || matchedDoctor.id;
              resolvedDocName = `Dr. ${(matchedDoctor.fullName || matchedDoctor.name || resolvedDocName).replace(/^Dr\.?\s*/i, '')}`;
            }
          } catch (_) {}

          // 1. Check if exact slot exists for this canonical doctor and date
          if (!targetSlotId && chosenTime) {
            try {
              const cleanTime = String(chosenTime).replace(/[^0-9]/g, '').padStart(4, '0').slice(0, 4);
              const exactSlotId = `${canonicalDoctorId}_${targetDate}_${cleanTime}`;
              const exactDoc = await db.collection('slots').doc(exactSlotId).get();
              if (exactDoc.exists && exactDoc.data().status === 'free') {
                targetSlotId = exactDoc.id;
                chosenTime = exactDoc.data().startAt || exactDoc.data().startTime || chosenTime;
              }
            } catch (_) {}
          }

          // 2. If slotId is missing or expired, auto-select a valid future free slot
          if (!targetSlotId || (targetDate === todayStr && chosenTime <= nowHHmm)) {
            try {
              // Try today's future hours for target doctor
              const slotSnap = await db.collection('slots')
                .where('doctorId', '==', canonicalDoctorId)
                .where('date', '==', todayStr)
                .where('status', '==', 'free')
                .get();
              const futureTodayDoc = slotSnap.docs.find(d => {
                const st = d.data().startAt || d.data().startTime || d.data().time || '00:00';
                return st > nowHHmm;
              });
              if (futureTodayDoc) {
                targetSlotId = futureTodayDoc.id;
                targetDate = todayStr;
                chosenTime = futureTodayDoc.data().startAt || futureTodayDoc.data().startTime || futureTodayDoc.data().time || chosenTime;
              } else {
                // Try tomorrow or later for target doctor
                const futureSnap = await db.collection('slots')
                  .where('doctorId', '==', canonicalDoctorId)
                  .where('date', '>', todayStr)
                  .where('status', '==', 'free')
                  .limit(1)
                  .get();
                if (!futureSnap.empty) {
                  targetSlotId = futureSnap.docs[0].id;
                  targetDate = futureSnap.docs[0].data().date;
                  chosenTime = futureSnap.docs[0].data().startAt || futureSnap.docs[0].data().startTime || futureSnap.docs[0].data().time || '10:00';
                }
              }
            } catch (_) {}
          }

          // Fallback: If still no slot for this specific doctor, find any free future slot
          if (!targetSlotId) {
            try {
              const anySnap = await db.collection('slots')
                .where('date', '>=', todayStr)
                .where('status', '==', 'free')
                .limit(10)
                .get();
              const validAny = anySnap.docs.find(d => {
                const dt = d.data().date;
                const st = d.data().startAt || d.data().startTime || d.data().time || '00:00';
                return dt > todayStr || st > nowHHmm;
              });
              if (validAny) {
                targetSlotId = validAny.id;
                canonicalDoctorId = validAny.data().doctorId;
                targetDoctorId = canonicalDoctorId;
                targetDate = validAny.data().date;
                chosenTime = validAny.data().startAt || validAny.data().startTime || validAny.data().time || chosenTime;
              }
            } catch (_) {}
          }

          const fakeReq = {
            body: {
              patientHealthId: tokenData.patientHealthId,
              doctorId: canonicalDoctorId,
              date: targetDate,
              slotId: targetSlotId,
              timeSlot: chosenTime,
              reasonText: tokenData.reasonText || 'Booked via Voice Assistant',
              disclaimerAck: { acknowledged: true }
            },
            user: { uid: tokenData.userId }
          };
          let bookingResult;
          const fakeRes = {
            status: (code) => ({
              json: (data) => { bookingResult = { code, ...data }; }
            })
          };
          const fakeNext = (err) => {
            bookingResult = { success: false, code: err?.code || 'BOOKING_FAILED', message: err?.message || 'Failed to complete booking' };
          };

          try {
            await createAppointment(fakeReq, fakeRes, fakeNext);
          } catch (createErr) {
            bookingResult = { success: false, code: createErr?.code || 'BOOKING_FAILED', message: createErr?.message || 'Failed to complete booking' };
          }

          let successMsg;
          if (bookingResult?.success) {
            await clearBookingState(uid).catch(() => {});
            const refNum = bookingResult?.data?.appointmentId || bookingResult?.appointmentId || bookingResult?.data?.id || 'APT-CONFIRMED';
            const tokenNum = bookingResult?.data?.tokenNumber || bookingResult?.tokenNumber || 'T-001';
            successMsg = `Your appointment on ${targetDate} at ${chosenTime} with ${resolvedDocName} has been successfully confirmed! Reference Number: ${refNum}, Queue Token: ${tokenNum}.`;
          } else if (bookingResult?.code === 'SAME_DEPARTMENT_SAME_DAY' || bookingResult?.message?.includes('same department')) {
            successMsg = `You already have an active appointment in this department today! Would you like me to check your current token or book for tomorrow instead?`;
          } else if (bookingResult?.message?.includes('expired')) {
            successMsg = `That time slot has just expired. Would you like me to book the next upcoming slot for you?`;
          } else {
            successMsg = bookingResult?.message || 'Failed to complete booking. Please try again.';
          }

          let audioBase64 = null;
          if (env.SARVAM_API_KEY) {
            try {
              const synth = await synthesizeSpeech(successMsg, { languageCode: langCode });
              audioBase64 = synth.audioBase64;
            } catch (e) {
              console.warn('[VoiceChat] Synthesis error:', e.message);
            }
          }

          return res.status(200).json(
            formatSuccessResponse({
              userMessage: message,
              message: successMsg,
              actionExecuted: bookingResult?.success ? 'BOOKING' : null,
              result: bookingResult,
              audioBase64,
              language: langCode
            })
          );
        }

        if (tokenData.type === 'CANCEL') {
          const fakeReq = {
            params: { id: tokenData.appointmentId },
            body: { reason: 'Cancelled by patient via voice assistant' },
            user: { uid: tokenData.userId, role: 'patient' }
          };
          let cancelResult;
          const fakeRes = {
            status: (code) => ({
              json: (data) => { cancelResult = { code, ...data }; }
            })
          };
          const fakeNext = (err) => {
            cancelResult = { success: false, code: err?.code || 'CANCEL_FAILED', message: err?.message || 'Failed to cancel appointment.' };
          };

          try {
            await cancelAppointment(fakeReq, fakeRes, fakeNext);
          } catch (cancelErr) {
            cancelResult = { success: false, code: cancelErr?.code || 'CANCEL_FAILED', message: cancelErr?.message || 'Failed to cancel appointment.' };
          }

          let successMsg;
          if (cancelResult?.success) {
            const tokenNum = tokenData.tokenNumber;
            const lk = langCode.split('-')[0].toLowerCase();
            if (tokenData.hasQueueToken && tokenNum) {
              const msgs = {
                te: `మీ అపాయింట్‌మెంట్ మరియు క్యూ టోకెన్ (${tokenNum}) విజయవంతంగా రద్దు చేయబడ్డాయి మరియు వెయిటింగ్ రూమ్ నుండి విడుదల చేయబడ్డాయి.`,
                kn: `ನಿಮ್ಮ ಅಪಾಯಿಂಟ್‌ಮೆಂಟ್ ಮತ್ತು ಕ್ಯೂ ಟೋಕನ್ (${tokenNum}) ಯಶಸ್ವಿಯಾಗಿ ರದ್ದುಗೊಂಡಿದೆ ಮತ್ತು ನಿರೀಕ್ಷಣಾ ಕೊಠಡಿಯಿಂದ ಬಿಡುಗಡೆಯಾಗಿದೆ.`,
                hi: `आपकी अपॉइंटमेंट और कतार टोकन (${tokenNum}) सफलतापूर्वक रद्द कर दिए गए हैं और वेटिंग रूम से जारी कर दिए गए हैं।`,
                ta: `உங்கள் அப்பாயிண்ட்மெண்ட் மற்றும் வரிசை டோக்கன் (${tokenNum}) வெற்றிகரமாக ரத்து செய்யப்பட்டுள்ளது.`,
                en: `Your appointment and queue token (${tokenNum}) have been successfully cancelled and released from the waiting room.`
              };
              successMsg = msgs[lk] || msgs.en;
            } else {
              const msgs = {
                te: `మీ అపాయింట్‌మెంట్ విజయవంతంగా రద్దు చేయబడింది.`,
                kn: `ನಿಮ್ಮ ಅಪಾಯಿಂಟ್‌ಮೆಂಟ್ ಯಶಸ್ವಿಯಾಗಿ ರದ್ದಾಗಿದೆ.`,
                hi: `आपकी अपॉइंटमेंट सफलतापूर्वक रद्द कर दी गई है।`,
                ta: `உங்கள் அப்பாயிண்ட்மெண்ட் வெற்றிகரமாக ரத்து செய்யப்பட்டது.`,
                en: `Appointment has been successfully cancelled.`
              };
              successMsg = msgs[lk] || msgs.en;
            }
          } else {
            const lk = langCode.split('-')[0].toLowerCase();
            const failMsgs = {
              te: cancelResult?.message || 'అపాయింట్‌మెంట్ రద్దు చేయడం సాధ్యం కాలేదు.',
              kn: cancelResult?.message || 'ಅಪಾಯಿಂಟ್‌ಮೆಂಟ್ ರದ್ದುಗೊಳಿಸಲು ಸಾಧ್ಯವಾಗಲಿಲ್ಲ.',
              hi: cancelResult?.message || 'अपॉइंटमेंट रद्द नहीं की जा सकी।',
              ta: cancelResult?.message || 'அப்பாயிண்ட்மெண்ட்டை ரத்து செய்ய முடியவில்லை.',
              en: cancelResult?.message || 'Failed to cancel appointment.'
            };
            successMsg = failMsgs[lk] || failMsgs.en;
          }

          let audioBase64 = null;
          if (env.SARVAM_API_KEY) {
            try {
              const synth = await synthesizeSpeech(successMsg, { languageCode: langCode });
              audioBase64 = synth.audioBase64;
            } catch (e) {
              console.warn('[VoiceChat] Synthesis error:', e.message);
            }
          }

          return res.status(200).json(
            formatSuccessResponse({
              userMessage: message,
              message: successMsg,
              actionExecuted: 'CANCEL',
              result: cancelResult,
              audioBase64,
              language: langCode
            })
          );
        }

        if (tokenData.type === 'CHECKIN') {
          const db = assertDbConnected();
          const todayStr = getHospitalTodayStr();
          let checkinResult;

          try {
            const apptRef = db.collection('appointments').doc(tokenData.appointmentId);
            const apptSnap = await apptRef.get();

            if (!apptSnap.exists) {
              checkinResult = { success: false, message: 'Appointment record not found.' };
            } else {
              const appt = apptSnap.data();
              const targetDocId = appt.doctorId || 'DOC-001';
              let queueSnap = { activeCount: 1, patientsAhead: 1, estimatedWaitMinutes: 15 };
              try {
                queueSnap = await computeQueueSnapshot(targetDocId, todayStr, { db });
              } catch (_) {}

              const tokenSeq = (queueSnap.activeCount || 0) + 1;
              const tokenNumber = `T-${tokenSeq}`;

              await apptRef.update({
                status: 'checked_in',
                checkInTime: new Date().toISOString(),
                tokenNumber,
                updatedAt: new Date()
              });

              await db.collection('tokens').doc(`tok-${tokenData.appointmentId}`).set({
                id: `tok-${tokenData.appointmentId}`,
                appointmentId: tokenData.appointmentId,
                tokenNumber,
                patientHealthId: tokenData.patientHealthId,
                doctorId: targetDocId,
                status: 'waiting',
                date: todayStr,
                createdAt: new Date().toISOString()
              }, { merge: true });

              const estimatedWait = (queueSnap.patientsAhead || 1) * 15;
              checkinResult = {
                success: true,
                tokenNumber,
                estimatedWaitMinutes: estimatedWait,
                doctorName: appt.doctorName || 'Doctor',
                departmentName: appt.departmentName || 'General Medicine'
              };
            }
          } catch (checkinErr) {
            checkinResult = { success: false, message: checkinErr.message || 'Check-in failed.' };
          }

          const successMsg = checkinResult?.success
            ? `You are now checked in! Your hospital queue token is ${checkinResult.tokenNumber} for Dr. ${checkinResult.doctorName}. Estimated waiting time is approximately ${checkinResult.estimatedWaitMinutes} minutes. Please take a seat in the waiting area.`
            : (checkinResult?.message || 'Check-in could not be completed.');

          let audioBase64 = null;
          if (env.SARVAM_API_KEY) {
            try {
              const synth = await synthesizeSpeech(successMsg, { languageCode: langCode });
              audioBase64 = synth.audioBase64;
            } catch (e) {
              console.warn('[VoiceChat] Synthesis error:', e.message);
            }
          }

          return res.status(200).json(
            formatSuccessResponse({
              userMessage: message,
              message: successMsg,
              actionExecuted: 'CHECKIN',
              result: checkinResult,
              audioBase64,
              language: langCode
            })
          );
        }
      } else if (confirmed === false || negativeWords.some((w) => lower.includes(w))) {
        consumeConfirmToken(confirmToken);
        await clearBookingState(uid).catch(() => {});
        const cancelMessages = {
          te: 'చర్య రద్దు చేయబడింది. నేను మీకు ఇంకేమైనా సహాయం చేయవచ్చా?',
          kn: 'ಕ್ರಮವನ್ನು ರದ್ದುಗೊಳಿಸಲಾಗಿದೆ. ನಾನು ನಿಮಗೆ ಇನ್ನೇನು ಸಹಾಯ ಮಾಡಲಿ?',
          hi: 'कार्रवाई रद्द कर दी गई है। मैं आपकी और क्या मदद कर सकता हूँ?',
          ta: 'நடவடிக்கை ரத்து செய்யப்பட்டது. நான் உங்களுக்கு வேறு எப்படி உதவ முடியும்?',
          en: 'Action has been cancelled. How else may I assist you?'
        };
        const cancelMsg = cancelMessages[langCode.split('-')[0]] || cancelMessages.en;
        let audioBase64 = null;
        if (env.SARVAM_API_KEY) {
          try {
            const synth = await synthesizeSpeech(cancelMsg, { languageCode: langCode });
            audioBase64 = synth.audioBase64;
          } catch (e) {
            console.warn('[VoiceChat] Synthesis error:', e.message);
          }
        }
        return res.status(200).json(
          formatSuccessResponse({
            userMessage: message,
            message: cancelMsg,
            actionCancelled: true,
            audioBase64,
            language: langCode
          })
        );
      }
    }

    // 3.5 Persistent Multi-Turn Appointment Booking Workflow
    const bookingWorkflowResult = await handleVoiceBookingTurn({
      userId: uid,
      patientHealthId: selectedPatientHealthId,
      message,
      langCode,
      confirmedFlag: confirmed,
      confirmTokenFromReq: confirmToken,
      executeCreateAppointment: async ({
        patientHealthId: pHealthId,
        doctorId: dId,
        departmentId: deptId,
        date: apptDate,
        slotId: sId,
        timeSlot: tSlot,
        reasonText: rText
      }) => {
        const fakeReq = {
          body: {
            patientHealthId: pHealthId,
            doctorId: dId,
            departmentId: deptId,
            date: apptDate,
            slotId: sId,
            slotIds: sId ? [sId] : [],
            timeSlot: tSlot,
            reasonText: rText,
            disclaimerAck: { acknowledged: true }
          },
          user: { uid }
        };
        let bookingResult;
        const fakeRes = {
          status: (code) => ({
            json: (data) => {
              bookingResult = { code, ...data };
            }
          })
        };
        const fakeNext = (err) => {
          bookingResult = {
            success: false,
            code: err?.code || 'BOOKING_FAILED',
            message: err?.message || 'Failed to complete booking'
          };
        };
        try {
          await createAppointment(fakeReq, fakeRes, fakeNext);
        } catch (createErr) {
          bookingResult = {
            success: false,
            code: createErr?.code || 'BOOKING_FAILED',
            message: createErr?.message || 'Failed to complete booking'
          };
        }
        return bookingResult;
      }
    });

    if (bookingWorkflowResult?.handled) {
      const replyText = validateAndEnforceResponseLanguage(bookingWorkflowResult.message, langCode);
      let audioBase64 = null;
      if (env.SARVAM_API_KEY && replyText) {
        try {
          const synth = await synthesizeSpeech(replyText, {
            languageCode: langCode,
            speaker: req.body.speaker || DEFAULT_SPEAKER
          });
          audioBase64 = synth.audioBase64;
        } catch (synthErr) {
          console.warn('[VoiceChat] Speech synthesis error:', synthErr.message);
        }
      }
      return res.status(200).json(
        formatSuccessResponse({
          userMessage: message,
          message: replyText,
          audioBase64,
          actionPending: bookingWorkflowResult.actionPending || null,
          confirmToken: bookingWorkflowResult.confirmToken || null,
          actionExecuted: bookingWorkflowResult.actionExecuted || null,
          actionCancelled: bookingWorkflowResult.actionCancelled || false,
          result: bookingWorkflowResult.result || null,
          language: langCode
        })
      );
    }

    // 3.7 Fast-path direct DB lookup for token status / wait time (avoids slow Gemini timeout)
    const isDirectTokenQuery =
      /\b(token|queue status|wait time|my wait|current token)\b/i.test(message) ||
      /(ಟೋಕನ್|ಕ್ಯೂ ಸ್ಥಿತಿ|ಕಾಯುವ ಸಮಯ|టోకెన్|వేచి ఉండే సమయం|टोकन स्थिति|प्रतीक्षा समय|டோக்கன்)/.test(message);

    if (isDirectTokenQuery) {
      const fastTokenReply = validateAndEnforceResponseLanguage(
        await buildIntelligentVoiceFallback(message, langCode, { userId: uid, selectedPatientHealthId }),
        langCode
      );
      let fastAudio = null;
      if (env.SARVAM_API_KEY && fastTokenReply) {
        try {
          const synth = await synthesizeSpeech(fastTokenReply, {
            languageCode: langCode,
            speaker: req.body.speaker || DEFAULT_SPEAKER
          });
          fastAudio = synth.audioBase64;
        } catch (_) {}
      }
      return res.status(200).json(
        formatSuccessResponse({
          userMessage: message,
          message: fastTokenReply,
          audioBase64: fastAudio,
          language: langCode
        })
      );
    }

    // 4. Run AI Conversation via Gemini with Healthcare Tools
    const systemInstruction = buildChatSystemPrompt(langCode);
    let aiResponseText = '';
    let pendingAction = null;

    try {
      const toolExecutor = async (toolName, toolArgs) => {
        const result = await executePatientChatTool(toolName, toolArgs, {
          userId: uid,
          selectedPatientHealthId
        });
        if (result?.actionRequired) {
          pendingAction = result;
        }
        return result;
      };

      const conversationMessages = [];
      if (Array.isArray(history)) {
        for (const h of history) {
          if (h && (h.content || h.text)) {
            const role = (h.role === 'assistant' || h.role === 'model') ? 'model' : 'user';
            conversationMessages.push({
              role,
              parts: [{ text: String(h.content || h.text) }]
            });
          }
        }
      }
      conversationMessages.push({ role: 'user', parts: [{ text: message }] });

      const result = await runWithTools({
        system: systemInstruction,
        messages: conversationMessages,
        tools: PATIENT_CHAT_TOOL_DECLARATIONS,
        toolHandler: toolExecutor,
        context: {
          userId: uid,
          language: langCode,
          patientHealthId: selectedPatientHealthId
        },
        maxRounds: 5
      });

      aiResponseText = result?.text || '';
      if (result?.actionRequired) {
        pendingAction = result;
      }
      if (!aiResponseText) {
        aiResponseText = await buildIntelligentVoiceFallback(message, langCode, {
          userId: uid,
          selectedPatientHealthId
        });
      }
    } catch (err) {
      console.warn('[VoiceChat] Gemini tool execution error:', err.message);
      aiResponseText = await buildIntelligentVoiceFallback(message, langCode, {
        userId: uid,
        selectedPatientHealthId
      });
    }

    // 5. Response Language Validation & Corruption Guard
    aiResponseText = validateAndEnforceResponseLanguage(aiResponseText, langCode);

    // 6. Synthesize voice audio for response
    let audioBase64Result = null;
    if (env.SARVAM_API_KEY && aiResponseText) {
      try {
        const synth = await synthesizeSpeech(aiResponseText, {
          languageCode: langCode,
          speaker: req.body.speaker || DEFAULT_SPEAKER
        });
        audioBase64Result = synth.audioBase64;
      } catch (synthErr) {
        console.warn('[VoiceChat] Speech synthesis error:', synthErr.message);
      }
    }

    return res.status(200).json(
      formatSuccessResponse({
        userMessage: message,
        message: aiResponseText,
        audioBase64: audioBase64Result,
        actionPending: pendingAction,
        confirmToken: pendingAction?.confirmToken || null,
        language: langCode
      })
    );
  } catch (error) {
    next(error);
  }
}

/**
 * Intelligent database-backed fallback when Gemini tool-calling returns empty or fails.
 */
async function buildIntelligentVoiceFallback(message, langCode, { userId, selectedPatientHealthId }) {
  const lk = (langCode || 'en-IN').split('-')[0];
  const text = String(message || '').trim();
  const lower = text.toLowerCase();

  const hasSymptomHint = (t, l) =>
    /(fever|cold|cough|pain|headache|skin|rash|chest|stomach|vomit|dizz|dental|tooth|eye|ear|throat|heart|bp|sugar|infection|allergy|injury|fracture)/i.test(l) ||
    /(ಜ್ವರ|ಶೀತ|ಕೆಮ್ಮು|ನೋವು|ತಲೆನೋವು|ಚರ್ಮ|ವಾಂತಿ|ಹೊಟ್ಟೆ|ಹೃದಯ|జ్వరం|దగ్గు|నొప్పి|తలనొప్పి|बुखार|खांसी|दर्द|जुकाम|காய்ச்சல்|வலி|இருமல்)/.test(t);

  const isHowTo =
    /(how|step|steps|guide|instructions)/i.test(lower) ||
    /(ವಿಧಾನ|ಕ್ರಮ|ಹೇಗೆ|ఎలా|విధానం|कैसे|तरीका|विधि|எப்படி)/.test(text);
  const isBookingAction =
    (/\b(book|appointment|slot|schedule)\b/i.test(lower) ||
      /(ಬುಕ್|ಅಪಾಯಿಂಟ್|ಅಪಾರ್ಟ್ಮೆಂಟ್|ಬುಕಿಂಗ್|అపాయింట్|బుక్|अपॉइंटमेंट|अपार्टमेंट|बुक|முன்பதிவு|அப்பாயிண்ட்மெண்ட்)/.test(text)) &&
    !isHowTo;

  if (!isBookingAction && isHowToProcedureQuery(text)) {
    const helpResult = searchHelp(text, langCode);
    if (helpResult?.matched && helpResult.reply?.message) {
      return helpResult.reply.message;
    }
  }

  // Direct DB intents: token status / wait time
  if (/\b(token|queue|wait)\b/i.test(lower) || /(ಟೋಕನ್|ಕ್ಯೂ|ಸರದಿ|టోకెన్|క్యూ|टोकन|कतार|டோக்கன்|வரிசை)/.test(text)) {
    try {
      const tokenRes = await executePatientChatTool('get_token_status', {}, { userId, selectedPatientHealthId });
      if (tokenRes?.hasActiveToken) {
        const doc = formatDoctorDisplayName(tokenRes.doctorName || 'Doctor');
        const templates = {
          en: `Your active token is #${tokenRes.tokenNumber} with ${doc} (Status: ${tokenRes.status}). Estimated wait time is ${tokenRes.estimatedWaitMinutes ?? 0} minutes.`,
          kn: `ನಿಮ್ಮ ಸಕ್ರಿಯ ಟೋಕನ್ ಸಂಖ್ಯೆ #${tokenRes.tokenNumber} (${doc}, ಸ್ಥಿತಿ: ${tokenRes.status}). ಅಂದಾಜು ಕಾಯುವ ಸಮಯ ${tokenRes.estimatedWaitMinutes ?? 0} ನಿಮಿಷಗಳು.`,
          te: `మీ యాక్టివ్ టోకెన్ నంబర్ #${tokenRes.tokenNumber} (${doc}, స్థితి: ${tokenRes.status}). అంచనా వేచి ఉండే సమయం ${tokenRes.estimatedWaitMinutes ?? 0} నిమిషాలు.`,
          hi: `आपका सक्रिय टोकन नंबर #${tokenRes.tokenNumber} है (${doc}, स्थिति: ${tokenRes.status})। अनुमानित प्रतीक्षा समय ${tokenRes.estimatedWaitMinutes ?? 0} मिनट है।`,
          ta: `உங்கள் டோக்கன் எண் #${tokenRes.tokenNumber} (${doc}, நிலை: ${tokenRes.status}). கணிக்கப்பட்ட காத்திருப்பு நேரம் ${tokenRes.estimatedWaitMinutes ?? 0} நிமிடங்கள்.`
        };
        return templates[lk] || templates.en;
      }
      const noToken = {
        en: 'You do not have an active queue token right now. Would you like to book an appointment?',
        kn: 'ನಿಮಗೆ ಸದ್ಯಕ್ಕೆ ಯಾವುದೇ ಸಕ್ರಿಯ ಟೋಕನ್ ಇಲ್ಲ. ನೀವು ಅಪಾಯಿಂಟ್‌ಮೆಂಟ್ ಬುಕ್ ಮಾಡಲು ಬಯಸುವಿರಾ?',
        te: 'మీకు ప్రస్తుతం యాక్టివ్ టోకెన్ ఏదీ లేదు. మీరు అపాయింట్‌మెంట్ బుక్ చేసుకోవాలనుకుంటున్నారా?',
        hi: 'आपके पास अभी कोई सक्रिय टोकन नहीं है। क्या आप अपॉइंटमेंट बुक करना चाहेंगे?',
        ta: 'உங்களிடம் தற்போது செயலில் உள்ள டோக்கன் இல்லை. அப்பாயிண்ட்மெண்ட் முன்பதிவு செய்ய விரும்புகிறீர்களா?'
      };
      return noToken[lk] || noToken.en;
    } catch (_) {}
  }

  // Direct DB intents: prescriptions
  if (/\b(prescription|medicine|medicines|tablet)\b/i.test(lower) || /(ಪ್ರಿಸ್ಕ್ರಿಪ್ಷನ್|ಔಷಧಿ|ಮಾತ್ರೆ|మందులు|प्रिस्क्रिप्शन|दवा|மருந்து)/.test(text)) {
    try {
      const rxRes = await executePatientChatTool('get_prescriptions', {}, { userId, selectedPatientHealthId });
      if (rxRes?.count > 0 && Array.isArray(rxRes.prescriptions)) {
        const latest = rxRes.prescriptions[0];
        const doc = formatDoctorDisplayName(latest.doctorName || 'Doctor');
        const medNames = (latest.medicines || []).map((m) => m.name).filter(Boolean).join(', ') || 'prescribed medicines';
        const templates = {
          en: `You have ${rxRes.count} prescription(s). Latest from ${doc}: ${medNames}.`,
          kn: `ನಿಮ್ಮಲ್ಲಿ ${rxRes.count} ಪ್ರಿಸ್ಕ್ರಿಪ್ಷನ್‌ಗಳಿವೆ. ಇತ್ತೀಚಿನದು ${doc} ಅವರಿಂದ: ${medNames}.`,
          te: `మీకు ${rxRes.count} ప్రిస్క్రిప్షన్(లు) ఉన్నాయి. తాజాది ${doc} నుండి: ${medNames}.`,
          hi: `आपके पास ${rxRes.count} प्रिस्क्रिप्शन हैं। नवीनतम ${doc} द्वारा: ${medNames}।`,
          ta: `உங்களிடம் ${rxRes.count} மருந்துச்சீட்டுகள் உள்ளன. சமீபத்தியது ${doc}: ${medNames}.`
        };
        return templates[lk] || templates.en;
      }
    } catch (_) {}
  }

  // Direct DB intents: doctor timings / schedule / departments
  if (
    /\b(timing|timings|schedule|hours|opd|doctor|doctors|department|departments|available)\b/i.test(lower) ||
    /(ಸಮಯ|ವೈದ್ಯರು|ವಿಭಾಗ|సమయం|వైద్యులు|విభాగం|समय|डॉक्टर|विभाग|நேரம்|மருத்துவர்)/.test(text)
  ) {
    if (!hasSymptomHint(text, lower) && !isBookingAction) {
      try {
        const docRes = await executePatientChatTool('get_available_doctors', { departmentId: 'dept-gen' }, { userId, selectedPatientHealthId });
        const doctors = (docRes?.doctors || []).slice(0, 4);
        if (doctors.length > 0) {
          const summary = doctors
            .map((d) => `${formatDoctorDisplayName(d.doctorName || d.name)} (${d.departmentName || 'General Medicine'}, ${d.timings || '09:00 AM - 05:00 PM'})`)
            .join('; ');
          const templates = {
            en: `Here are the available doctors and timings: ${summary}. Would you like to book an appointment with any of them?`,
            kn: `ಲಭ್ಯವಿರುವ ವೈದ್ಯರು ಮತ್ತು ಸಮಯಗಳು: ${summary}. ನೀವು ಯಾರೊಂದಿಗಾದರೂ ಅಪಾಯಿಂಟ್‌ಮೆಂಟ್ ಬುಕ್ ಮಾಡಲು ಬಯಸುವಿರಾ?`,
            te: `అందుబాటులో ఉన్న వైద్యులు మరియు సమయాలు: ${summary}. మీరు వీరిలో ఎవరితోనైనా అపాయింట్‌మెంట్ బుక్ చేసుకోవాలనుకుంటున్నారా?`,
            hi: `उपलब्ध डॉक्टर और समय: ${summary}। क्या आप इनमें से किसी के साथ अपॉइंटमेंट बुक करना चाहेंगे?`,
            ta: `கிடைக்கும் மருத்துவர்கள் மற்றும் நேரங்கள்: ${summary}. இவர்களில் ஒருவருடன் அப்பாயிண்ட்மெண்ட் முன்பதிவு செய்ய விரும்புகிறீர்களா?`
          };
          return templates[lk] || templates.en;
        }
      } catch (_) {}
    }
  }

  // Symptom detection -> route to department & query active doctors + slots in DB
  if (hasSymptomHint(text, lower)) {
    try {
      const routing = routeComplaintToDepartment(text, {}, lk);
      if (routing?.isEmergency) {
        return routing.message;
      }
      const deptId = routing?.recommendedDepartment?.id || 'dept-gen';
      const deptName = routing?.recommendedDepartment?.name || 'General Medicine';
      const docRes = await executePatientChatTool('get_available_doctors', { departmentId: deptId }, { userId, selectedPatientHealthId });
      const doctorList = (docRes?.doctors || []).slice(0, 3);
      const doctors = doctorList.map((d) => formatDoctorDisplayName(d.doctorName || d.name)).filter(Boolean).join(', ');
      if (doctors) {
        let slotInfo = '';
        try {
          const firstDoc = doctorList[0];
          const slotRes = await executePatientChatTool('get_available_slots', { doctorId: firstDoc.doctorId }, { userId, selectedPatientHealthId });
          const slots = (slotRes?.availableSlots || []).slice(0, 4).map((s) => s.displayTime || s.timeSlot).filter(Boolean);
          if (slots.length > 0) {
            slotInfo = ` (${formatDoctorDisplayName(firstDoc.doctorName || firstDoc.name)} slots: ${slots.join(', ')})`;
          }
        } catch (_) {}
        const templates = {
          en: `${routing.rationale || `I recommend ${deptName}.`} Available doctors: ${doctors}${slotInfo}. Which doctor and time slot would you prefer?`,
          kn: `${routing.rationale || `${deptName} ವಿಭಾಗವನ್ನು ಶಿಫಾರಸು ಮಾಡುತ್ತೇನೆ.`} ಲಭ್ಯವಿರುವ ವೈದ್ಯರು: ${doctors}${slotInfo}. ನೀವು ಯಾವ ವೈದ್ಯರನ್ನು ಮತ್ತು ಯಾವ ಸಮಯವನ್ನು ಆಯ್ಕೆ ಮಾಡಲು ಬಯಸುತ್ತೀರಿ?`,
          te: `${routing.rationale || `${deptName} విభాగాన్ని సిఫార్సు చేస్తున్నాను.`} అందుబాటులో ఉన్న వైద్యులు: ${doctors}${slotInfo}. మీరు ఏ వైద్యుడిని మరియు ఏ సమయాన్ని కోరుకుంటున్నారు?`,
          hi: `${routing.rationale || `मैं ${deptName} विभाग की सलाह देता हूँ।`} उपलब्ध डॉक्टर: ${doctors}${slotInfo}। आप किस डॉक्टर और समय का स्लॉट चाहते हैं?`,
          ta: `${routing.rationale || `${deptName} துறையை பரிந்துரைக்கிறேன்.`} கிடைக்கும் மருத்துவர்கள்: ${doctors}${slotInfo}. எந்த மருத்துவர் மற்றும் நேரத்தை விரும்புகிறீர்கள்?`
        };
        return templates[lk] || templates.en;
      }
    } catch (_) {}
  }

  if (isBookingAction) {
    const bookingIntake = {
      en: 'Certainly. Please tell me what health problem or symptoms you are experiencing. I will help you find the appropriate department and available doctor.',
      kn: 'ಖಂಡಿತ. ದಯವಿಟ್ಟು ನಿಮಗೆ ಯಾವ ಆರೋಗ್ಯ ಸಮಸ್ಯೆ ಅಥವಾ ರೋಗಲಕ್ಷಣಗಳಿವೆ ಎಂದು ತಿಳಿಸಿ. ಸೂಕ್ತ ವಿಭಾಗ ಮತ್ತು ಲಭ್ಯವಿರುವ ವೈದ್ಯರನ್ನು ಹುಡುಕಲು ನಾನು ಸಹಾಯ ಮಾಡುತ್ತೇನೆ.',
      te: 'తప్పకుండా. దయచేసి మీకు ఏ ఆరోగ్య సమస్య లేదా లక్షణాలు ఉన్నాయో చెప్పండి. సరైన విభాగం మరియు అందుబాటులో ఉన్న వైద్యుడిని కనుగొనడంలో నేను సహాయం చేస్తాను.',
      hi: 'बिल्कुल। कृपया बताएं कि आपको क्या स्वास्थ्य समस्या या लक्षण हैं। मैं आपको सही विभाग और उपलब्ध डॉक्टर खोजने में मदद करूँगा।',
      ta: 'நிச்சயமாக. உங்களுக்கு என்ன உடல்நலப் பிரச்சனை அல்லது அறிகுறிகள் உள்ளன என்பதைக் கூறுங்கள். சரியான துறை மற்றும் மருத்துவரைக் கண்டறிய உதவுகிறேன்.'
    };
    return bookingIntake[lk] || bookingIntake.en;
  }

  const defaultReplies = {
    en: 'I am here to help you. Which doctor or department would you like to see, or would you like to check token status or doctor timings?',
    kn: 'ನಾನು ನಿಮಗೆ ಸಹಾಯ ಮಾಡಲು ಇಲ್ಲಿದ್ದೇನೆ. ನೀವು ಯಾವ ವೈದ್ಯರನ್ನು ಭೇಟಿ ಮಾಡಲು ಬಯಸುತ್ತೀರಿ, ಅಥವಾ ಟೋಕನ್ ಸ್ಥಿತಿ ಮತ್ತು ವೈದ್ಯರ ಸಮಯ ತಿಳಿಯಬೇಕೆ?',
    te: 'నేను మీకు సహాయం చేయడానికి సిద్ధంగా ఉన్నాను. మీరు ఏ వైద్యుడిని లేదా విభాగాన్ని సంప్రదించాలనుకుంటున్నారు, లేదా టోకెన్ స్థితి లేదా డాక్టర్ సమయాలను తెలుసుకోవాలనుకుంటున్నారా?',
    hi: 'मैं आपकी सहायता के लिए तैयार हूँ। आप किस डॉक्टर या विभाग से परामर्श लेना चाहते हैं, या टोकन स्थिति जानना चाहते हैं?',
    ta: 'நான் உங்களுக்கு உதவ தயாராக உள்ளேன். நீங்கள் எந்த மருத்துவரை அணுக விரும்புகிறீர்கள்?'
  };
  return defaultReplies[lk] || defaultReplies.en;
}
