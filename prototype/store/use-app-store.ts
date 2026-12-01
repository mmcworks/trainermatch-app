"use client";

import { create } from "zustand";
import { persist, createJSONStorage } from "zustand/middleware";

// Armazenamento seguro que previne QuotaExceededError no Safari / iOS WebKit
const safeStorage = createJSONStorage(() => ({
  getItem: (name: string) => {
    try {
      if (typeof window === "undefined") return null;
      return localStorage.getItem(name);
    } catch {
      return null;
    }
  },
  setItem: (name: string, value: string) => {
    try {
      if (typeof window === "undefined") return;
      localStorage.setItem(name, value);
    } catch (e) {
      console.warn("Storage quota exceeded or restricted on mobile, write safely ignored:", e);
    }
  },
  removeItem: (name: string) => {
    try {
      if (typeof window === "undefined") return;
      localStorage.removeItem(name);
    } catch {}
  }
}));

// Limpeza de emergência de caches de imagens base64 antigos que estouraram os 5MB do Safari
if (typeof window !== "undefined") {
  try {
    const keysToPurge: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && (k.startsWith("trainermatch_") || k === "trainermatch-app-storage" || k === "trainermatch-storage-v2")) {
        // Remove caches gigantes legados de imagens e documentos
        if (k.includes("cache") || k.includes("docs") || k.includes("storage")) {
          keysToPurge.push(k);
        }
      }
    }
    keysToPurge.forEach((k) => {
      try { localStorage.removeItem(k); } catch (e) {}
    });
  } catch (e) {}
}
import {
  Gym,
  Instructor,
  Shift,
  Proposal,
  DayAvailability,
  PricingRules,
  CriteriaBreakdown,
  GymCriteriaBreakdown,
  StoredShiftReview,
  MOCK_GYMS,
  MOCK_INSTRUCTORS,
  formatDateDDMMAAAA,
  canCancelShift,
  canEditReview,
  WorkExperience,
  getTodayDateString
} from "./mock-data";
import { estimateDistanceBetweenLocations } from "./brazil-locations";

export const MIN_TRANSIT_MINUTES = 30;

export interface ShiftConflictResult {
  hasConflict: boolean;
  conflictType?: "overlap" | "transit";
  conflictMessage?: string;
  conflictingShift?: Shift;
  conflictingGym?: Gym;
}

export function checkInstructorShiftConflict(
  instructorId: string,
  targetShift: Shift,
  allShifts: Shift[],
  allGyms: Gym[] = [],
  transitMinutes = MIN_TRANSIT_MINUTES
): ShiftConflictResult {
  if (!targetShift.date || !targetShift.startTime || !targetShift.endTime) {
    return { hasConflict: false };
  }

  const targetStart = timeToMinutes(targetShift.startTime);
  const targetEnd = timeToMinutes(targetShift.endTime);

  // Aulas já confirmadas ou realizadas deste professor na mesma data
  const instructorConfirmedShifts = allShifts.filter(
    (s) =>
      s.id !== targetShift.id &&
      s.date === targetShift.date &&
      s.confirmedInstructorId === instructorId &&
      (s.status === "confirmado" || s.status === "realizada")
  );

  for (const existingShift of instructorConfirmedShifts) {
    const existingStart = timeToMinutes(existingShift.startTime);
    const existingEnd = timeToMinutes(existingShift.endTime);
    const existingGym = allGyms.find((g) => g.id === existingShift.gymId);
    const existingGymName = existingGym?.name || "Outra Academia";
    const targetGym = allGyms.find((g) => g.id === targetShift.gymId);
    const targetGymName = targetGym?.name || "Esta Academia";

    // 1. Checagem de sobreposição direta de horário
    const overlapStart = Math.max(targetStart, existingStart);
    const overlapEnd = Math.min(targetEnd, existingEnd);
    if (overlapStart < overlapEnd) {
      return {
        hasConflict: true,
        conflictType: "overlap",
        conflictMessage: `Conflito direto: você já tem aula confirmada das ${existingShift.startTime} às ${existingShift.endTime} em ${existingGymName}.`,
        conflictingShift: existingShift,
        conflictingGym: existingGym
      };
    }

    // 2. Checagem de deslocamento entre academias diferentes
    const isDifferentGym = targetShift.gymId !== existingShift.gymId;
    if (isDifferentGym) {
      // Caso A: Aula existente termina antes da nova aula começar
      if (targetStart >= existingEnd) {
        const gap = targetStart - existingEnd;
        if (gap < transitMinutes) {
          return {
            hasConflict: true,
            conflictType: "transit",
            conflictMessage: `Deslocamento insuficiente: sua aula em ${existingGymName} termina às ${existingShift.endTime} e esta aula em ${targetGymName} começa às ${targetShift.startTime}. O intervalo é de apenas ${gap} min (mínimo necessário: ${transitMinutes} min).`,
            conflictingShift: existingShift,
            conflictingGym: existingGym
          };
        }
      }

      // Caso B: Nova aula termina antes da aula existente começar
      if (existingStart >= targetEnd) {
        const gap = existingStart - targetEnd;
        if (gap < transitMinutes) {
          return {
            hasConflict: true,
            conflictType: "transit",
            conflictMessage: `Deslocamento insuficiente: esta aula em ${targetGymName} termina às ${targetShift.endTime} e sua aula em ${existingGymName} começa às ${existingShift.startTime}. O intervalo é de apenas ${gap} min (mínimo necessário: ${transitMinutes} min).`,
            conflictingShift: existingShift,
            conflictingGym: existingGym
          };
        }
      }
    }
  }

  return { hasConflict: false };
}

// Verifica se há sobreposição direta de horário com atividade externa vigente do professor
export function checkExternalWorkConflict(
  instructor: Instructor | undefined,
  dateStr: string,
  startTime: string,
  endTime: string
): { hasConflict: boolean; conflictMessage?: string; experience?: WorkExperience } {
  if (!instructor?.workExperiences || !dateStr || !startTime || !endTime) {
    return { hasConflict: false };
  }

  const [year, month, day] = dateStr.split("-").map(Number);
  const dateObj = new Date(year, month - 1, day);
  const dayOfWeek = dateObj.getDay(); // 0 = Domingo, 1 = Segunda, ..., 6 = Sábado

  const targetStart = timeToMinutes(startTime);
  const targetEnd = timeToMinutes(endTime);

  const activeExperiences = instructor.workExperiences.filter(
    (exp) => exp.isCurrent && exp.schedule && exp.schedule.length > 0
  );

  for (const exp of activeExperiences) {
    const daySchedule = exp.schedule?.find((d) => d.dayOfWeek === dayOfWeek && d.active);
    if (!daySchedule || !daySchedule.slots) continue;

    for (const slot of daySchedule.slots) {
      const slotStart = timeToMinutes(slot.start);
      const slotEnd = timeToMinutes(slot.end);

      const overlapStart = Math.max(targetStart, slotStart);
      const overlapEnd = Math.min(targetEnd, slotEnd);

      if (overlapStart < overlapEnd) {
        return {
          hasConflict: true,
          conflictMessage: `Conflito de agenda: você possui expediente externo ativo cadastrado na academia ${exp.companyName} (${exp.neighborhood || exp.city}) das ${slot.start} às ${slot.end}.`,
          experience: exp
        };
      }
    }
  }

  return { hasConflict: false };
}

// Verifica se a aula é próxima ao expediente externo e requer aviso de deslocamento (não bloqueante)
export function checkExternalWorkDisplacementWarning(
  instructor: Instructor | undefined,
  targetGym: Gym | undefined,
  dateStr: string,
  startTime: string,
  endTime: string,
  warningThresholdMinutes = 60
): {
  needsWarning: boolean;
  fromLocation?: string;
  toLocation?: string;
  distanceKm?: number;
  transitMinutes?: number;
  message?: string;
  experience?: WorkExperience;
} {
  if (!instructor?.workExperiences || !targetGym || !dateStr || !startTime || !endTime) {
    return { needsWarning: false };
  }

  const [year, month, day] = dateStr.split("-").map(Number);
  const dateObj = new Date(year, month - 1, day);
  const dayOfWeek = dateObj.getDay();

  const targetStart = timeToMinutes(startTime);
  const targetEnd = timeToMinutes(endTime);

  const activeExperiences = instructor.workExperiences.filter(
    (exp) => exp.isCurrent && exp.schedule && exp.schedule.length > 0
  );

  for (const exp of activeExperiences) {
    const daySchedule = exp.schedule?.find((d) => d.dayOfWeek === dayOfWeek && d.active);
    if (!daySchedule || !daySchedule.slots) continue;

    for (const slot of daySchedule.slots) {
      const slotStart = timeToMinutes(slot.start);
      const slotEnd = timeToMinutes(slot.end);

      const { distanceKm, transitMinutes } = estimateDistanceBetweenLocations(
        exp.neighborhood || "",
        exp.city || "Vitória",
        targetGym.neighborhood || "",
        targetGym.city || "Vitória"
      );

      // Caso 1: Expediente externo termina pouco antes da aula começar
      if (targetStart >= slotEnd) {
        const gap = targetStart - slotEnd;
        if (gap < Math.max(warningThresholdMinutes, transitMinutes + 10)) {
          return {
            needsWarning: true,
            fromLocation: `${exp.companyName} (${exp.neighborhood || exp.city})`,
            toLocation: `${targetGym.name} (${targetGym.neighborhood || targetGym.city})`,
            distanceKm,
            transitMinutes,
            message: `Seu expediente na ${exp.companyName} (${exp.neighborhood || exp.city}) encerra às ${slot.end} e a aula na ${targetGym.name} começa às ${startTime}. O intervalo é de ${gap} min para uma distância estimada de ${distanceKm} km (~${transitMinutes} min de trânsito).`,
            experience: exp
          };
        }
      }

      // Caso 2: Aula termina pouco antes do expediente externo começar
      if (slotStart >= targetEnd) {
        const gap = slotStart - targetEnd;
        if (gap < Math.max(warningThresholdMinutes, transitMinutes + 10)) {
          return {
            needsWarning: true,
            fromLocation: `${targetGym.name} (${targetGym.neighborhood || targetGym.city})`,
            toLocation: `${exp.companyName} (${exp.neighborhood || exp.city})`,
            distanceKm,
            transitMinutes,
            message: `Esta aula na ${targetGym.name} termina às ${endTime} e seu expediente externo na ${exp.companyName} começa às ${slot.start}. O intervalo é de ${gap} min para uma distância estimada de ${distanceKm} km (~${transitMinutes} min de trânsito).`,
            experience: exp
          };
        }
      }
    }
  }

  return { needsWarning: false };
}

export interface RecommendationMatch {
  instructor: Instructor;
  dayOfWeek: number;
  dayName: string;
  isAvailableOnDay: boolean;
  isModalityMatch: boolean;
  overlapMinutes: number;
  overlapHours: number;
  matchScore: number; // 0 a 100%
  matchingSlotsText: string;
  isFullMatch: boolean;
  isExactMatch: boolean; // Coincidência idêntica com o início e término da vaga
  coverageType: "exact" | "full" | "partial" | "none"; // Tipo de cobertura
  isRecommended: boolean;
  hasActiveProposal?: boolean;
  hasConflict?: boolean;
  conflictType?: "overlap" | "transit";
  conflictMessage?: string;
}

export function timeToMinutes(timeStr: string): number {
  if (!timeStr) return 0;
  const [h, m] = timeStr.split(":").map(Number);
  return (h || 0) * 60 + (m || 0);
}

export interface CheckInEligibilityResult {
  canCheckIn: boolean;
  status: "disponivel" | "dia_futuro" | "dia_passado" | "horario_cedo" | "horario_encerrado";
  message: string;
}

export function checkCheckInEligibility(
  shiftDate: string,
  startTime: string,
  endTime: string,
  currentSimulatedDate?: string,
  currentSimulatedTime?: string
): CheckInEligibilityResult {
  const now = new Date();

  // Determina a data atual de referência
  let todayStr = currentSimulatedDate || getTodayDateString();

  // Determina o horário atual de referência
  let currentTimeStr = currentSimulatedTime;
  if (!currentTimeStr) {
    currentTimeStr = now.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
  }

  // 1. Verificação de Data
  if (shiftDate > todayStr) {
    return {
      canCheckIn: false,
      status: "dia_futuro",
      message: `Bloqueado: Aula em dia posterior (${formatDateDDMMAAAA(shiftDate)}). O check-in só é liberado no mesmo dia da aula.`
    };
  }

  if (shiftDate < todayStr) {
    return {
      canCheckIn: false,
      status: "dia_passado",
      message: `Bloqueado: A data desta aula (${formatDateDDMMAAAA(shiftDate)}) já expirou.`
    };
  }

  // 2. Mesma Data: Verificação de Horário
  const currentMinutes = timeToMinutes(currentTimeStr);
  const startMinutes = timeToMinutes(startTime);
  const endMinutes = timeToMinutes(endTime);

  // Tolerância: liberado 60 minutos antes do início até 30 minutos após o término
  const earlyToleranceMinutes = 60;
  const earliestAllowedMinutes = startMinutes - earlyToleranceMinutes;

  if (currentMinutes < earliestAllowedMinutes) {
    const earlyHour = Math.floor(Math.max(0, earliestAllowedMinutes) / 60);
    const earlyMin = Math.max(0, earliestAllowedMinutes) % 60;
    const earlyTimeFormatted = `${String(earlyHour).padStart(2, "0")}:${String(earlyMin).padStart(2, "0")}`;
    return {
      canCheckIn: false,
      status: "horario_cedo",
      message: `Aguarde o horário da aula: início liberado a partir das ${earlyTimeFormatted} (60 min antes das ${startTime}).`
    };
  }

  if (currentMinutes > endMinutes + 30) {
    return {
      canCheckIn: false,
      status: "horario_encerrado",
      message: `O horário desta aula (${startTime} às ${endTime}) já foi encerrado.`
    };
  }

  return {
    canCheckIn: true,
    status: "disponivel",
    message: "Horário liberado para início da aula."
  };
}

export function checkGymValidationEligibility(
  shiftDate: string,
  startTime: string,
  currentSimulatedDate?: string,
  currentSimulatedTime?: string
): { canValidate: boolean; message?: string } {
  const now = new Date();
  let todayStr = currentSimulatedDate || getTodayDateString();

  // Se a data da aula for futura
  if (shiftDate > todayStr) {
    return {
      canValidate: false,
      message: `Não é possível validar presença antes da data da aula (${formatDateDDMMAAAA(shiftDate)}). A validação só é permitida no dia e horário agendado.`
    };
  }

  // Se for no mesmo dia, verifica se o horário de início da aula já foi atingido (com 30 min de tolerância prévia)
  if (shiftDate === todayStr) {
    let currentTimeStr = currentSimulatedTime;
    if (!currentTimeStr) {
      currentTimeStr = now.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
    }
    const currentMinutes = timeToMinutes(currentTimeStr);
    const startMinutes = timeToMinutes(startTime);
    // Permite validar a partir de 30 minutos antes do início (quando o professor já fez check-in)
    if (currentMinutes < startMinutes - 30) {
      return {
        canValidate: false,
        message: `Aguarde o horário da aula: a validação de presença é liberada a partir de 30 minutos antes do início (${startTime}).`
      };
    }
  }

  return { canValidate: true };
}

export function getInstructorMatchForShift(
  instructor: Instructor,
  shift: Shift,
  allShifts?: Shift[],
  allGyms?: Gym[]
): RecommendationMatch {
  if (!shift.date) {
    return {
      instructor,
      dayOfWeek: 1,
      dayName: "Segunda-feira",
      isAvailableOnDay: false,
      isModalityMatch: false,
      overlapMinutes: 0,
      overlapHours: 0,
      matchScore: 0,
      matchingSlotsText: "Sem horário",
      isFullMatch: false,
      isExactMatch: false,
      coverageType: "none",
      isRecommended: false
    };
  }

  const [y, m, d] = shift.date.split("-").map(Number);
  const dateObj = new Date(y, m - 1, d);
  const dayOfWeek = dateObj.getDay();

  const dayAvail = instructor.availability?.find((a) => a.dayOfWeek === dayOfWeek);
  const dayName = dayAvail?.dayName || "Dia";
  const isAvailableOnDay = !!dayAvail?.active;

  const isModalityMatch = instructor.modalities.some(
    (mod) =>
      mod.toLowerCase().includes(shift.modality.toLowerCase()) ||
      shift.modality.toLowerCase().includes(mod.toLowerCase())
  );

  const shiftStart = timeToMinutes(shift.startTime);
  const shiftEnd = timeToMinutes(shift.endTime);
  const shiftDuration = Math.max(1, shiftEnd - shiftStart);

  let totalOverlapMinutes = 0;
  const matchingSlotTexts: string[] = [];
  let hasExactSlot = false;

  if (isAvailableOnDay && dayAvail?.slots) {
    for (const slot of dayAvail.slots) {
      const slotStart = timeToMinutes(slot.start);
      const slotEnd = timeToMinutes(slot.end);
      const overlapStart = Math.max(shiftStart, slotStart);
      const overlapEnd = Math.min(shiftEnd, slotEnd);
      const overlap = Math.max(0, overlapEnd - overlapStart);

      // Coincidência idêntica com o início e término da vaga
      if (slotStart === shiftStart && slotEnd === shiftEnd) {
        hasExactSlot = true;
      }

      if (overlap > 0) {
        totalOverlapMinutes += overlap;
        matchingSlotTexts.push(`${slot.start} – ${slot.end}`);
      }
    }
  }

  const overlapHours = Math.round((totalOverlapMinutes / 60) * 10) / 10;
  const matchScore = Math.min(100, Math.round((totalOverlapMinutes / shiftDuration) * 100));
  const isFullMatch = matchScore >= 95 || totalOverlapMinutes >= shiftDuration;
  const isExactMatch = hasExactSlot;

  let coverageType: "exact" | "full" | "partial" | "none" = "none";
  if (isExactMatch) {
    coverageType = "exact";
  } else if (isFullMatch) {
    coverageType = "full";
  } else if (totalOverlapMinutes > 0) {
    coverageType = "partial";
  }

  let hasConflict = false;
  let conflictType: "overlap" | "transit" | undefined;
  let conflictMessage: string | undefined;

  if (allShifts) {
    const conflict = checkInstructorShiftConflict(instructor.id, shift, allShifts, allGyms || []);
    if (conflict.hasConflict) {
      hasConflict = true;
      conflictType = conflict.conflictType;
      conflictMessage = conflict.conflictMessage;
    }
  }

  if (!hasConflict) {
    const externalConflict = checkExternalWorkConflict(instructor, shift.date, shift.startTime, shift.endTime);
    if (externalConflict.hasConflict) {
      hasConflict = true;
      conflictType = "overlap";
      conflictMessage = externalConflict.conflictMessage;
    }
  }

  const isRecommended = isAvailableOnDay && isModalityMatch && totalOverlapMinutes > 0 && !hasConflict;

  return {
    instructor,
    dayOfWeek,
    dayName,
    isAvailableOnDay,
    isModalityMatch,
    overlapMinutes: totalOverlapMinutes,
    overlapHours,
    matchScore,
    matchingSlotsText: matchingSlotTexts.length > 0 ? matchingSlotTexts.join(", ") : "Sem sobreposição",
    isFullMatch,
    isExactMatch,
    coverageType,
    isRecommended,
    hasConflict,
    conflictType,
    conflictMessage
  };
}

export function getRecommendedInstructorsForShift(
  shift: Shift | undefined,
  instructors: Instructor[],
  sortBy: "horarios" | "valores" | "avaliacao" = "horarios",
  allShifts?: Shift[],
  allGyms?: Gym[],
  proposals?: Proposal[]
): RecommendationMatch[] {
  if (!shift) return [];
  // Filtra apenas instrutores ativos e não excluídos (elimina usuários inexistentes como José da Silva)
  const activeInstructors = instructors.filter(
    (inst) => !inst.isDeleted && inst.isActive !== false && !inst.name?.toLowerCase().includes("josé da silva") && inst.cref !== "12345/ES"
  );
  const matches = activeInstructors.map((inst) => {
    const match = getInstructorMatchForShift(inst, shift, allShifts, allGyms);
    const hasProposal = Boolean(proposals?.some((p) => p.shiftId === shift.id && p.instructorId === inst.id && p.status !== "recusada" && p.status !== "expirada"));
    return {
      ...match,
      hasActiveProposal: hasProposal
    };
  });

  return matches.sort((a, b) => {
    // -1º critério de OURO: Professores com proposta/candidatura para esta vaga FICAM SEMPRE NO TOPO!
    if (a.hasActiveProposal !== b.hasActiveProposal) {
      return a.hasActiveProposal ? -1 : 1;
    }

    // 0º critério: conflito de horário/deslocamento vai para o fim
    if (a.hasConflict !== b.hasConflict) {
      return a.hasConflict ? 1 : -1;
    }

    // 1º critério: recomendado primeiro
    if (a.isRecommended !== b.isRecommended) {
      return a.isRecommended ? -1 : 1;
    }

    // Função auxiliar para classificar a abrangência de horários:
    // Nível 3: Intervalo idêntico ao da vaga (ex: 08h às 12h)
    // Nível 2: Cobertura total do intervalo da vaga (100% ou mais)
    // Nível 1: Cobertura parcial dentro da faixa da vaga (ex: 09h às 11h dentro de 08h às 12h)
    // Nível 0: Sem cobertura
    const getCoverageRank = (m: RecommendationMatch) => {
      if (m.isExactMatch) return 3;
      if (m.isFullMatch) return 2;
      if (m.overlapMinutes > 0) return 1;
      return 0;
    };

    const rankA = getCoverageRank(a);
    const rankB = getCoverageRank(b);

    if (sortBy === "horarios") {
      // Regra de ouro: professor com mesmo intervalo ou cobertura total SEMPRE primeiro!
      if (rankB !== rankA) {
        return rankB - rankA;
      }
      // Se ambos tiverem o mesmo ranking de cobertura, maior quantidade de minutos sobrepostos
      if (b.overlapMinutes !== a.overlapMinutes) {
        return b.overlapMinutes - a.overlapMinutes;
      }
      return b.matchScore - a.matchScore;
    }

    if (sortBy === "valores") {
      // Mesmo ordenando por valores, manter professores com cobertura total à frente de parciais
      if (rankB >= 2 && rankA < 2) return 1;
      if (rankA >= 2 && rankB < 2) return -1;

      // Menor valor de hora-aula primeiro
      if (a.instructor.hourlyRate !== b.instructor.hourlyRate) {
        return a.instructor.hourlyRate - b.instructor.hourlyRate;
      }
      return b.overlapMinutes - a.overlapMinutes;
    }

    if (sortBy === "avaliacao") {
      // Manter professores com cobertura total à frente de parciais
      if (rankB >= 2 && rankA < 2) return 1;
      if (rankA >= 2 && rankB < 2) return -1;

      // Professores com avaliações reais (> 0) ficam à frente de novos sem notas
      const countA = a.instructor.ratingCount || 0;
      const countB = b.instructor.ratingCount || 0;
      if (countA === 0 && countB > 0) return 1;
      if (countB === 0 && countA > 0) return -1;

      return b.instructor.rating - a.instructor.rating;
    }

    return 0;
  });
}

export function calculateSuggestedRate(
  gym: Gym | undefined,
  modality: string,
  startTime: string,
  dateStr: string
): number {
  if (!gym?.pricingRules) return 45;
  const baseRate = gym.pricingRules.modalityRates[modality] || 40;
  let addition = 0;

  if (startTime) {
    const [h] = startTime.split(":").map(Number);
    if (h >= 18) {
      addition += gym.pricingRules.peakHourAddition || 0;
    }
  }

  if (dateStr) {
    const [y, m, d] = dateStr.split("-").map(Number);
    const dayOfWeek = new Date(y, m - 1, d).getDay();
    if (dayOfWeek === 0 || dayOfWeek === 6) {
      addition += gym.pricingRules.weekendAddition || 0;
    }
  }

  return baseRate + addition;
}

interface AppState {
  // Estado de carregamento e sincronização
  isLoaded: boolean;
  syncWithBackend: () => Promise<void>;

  // Dados
  gyms: Gym[];
  instructors: Instructor[];
  shifts: Shift[];
  proposals: Proposal[];
  
  // Contexto da sessão e autenticação
  isAuthenticated: boolean;
  userEmail: string;
  userName: string;
  currentRole: "professor" | "academia";
  activeInstructorId: string;
  activeGymId: string;
  
  // Ações de Autenticação
  login: (email: string, passwordOrRole?: string, maybeRole?: "professor" | "academia") => Promise<{ success: boolean; requiresVerification?: boolean; email?: string; devCode?: string; error?: string }>;
  logout: () => Promise<void>;
  deleteAccount: () => Promise<boolean>;
  registerUser: (data: { name: string; email: string; password?: string; role: "professor" | "academia"; doc: string; crefOrCnpj: string; phone?: string; logoOrAvatar?: string }) => Promise<{ success: boolean; requiresVerification?: boolean; email?: string; code?: string; devCode?: string; emailDeliveryError?: string; error?: string }>;
  verifyEmail: (email: string, code: string) => Promise<{ success: boolean; error?: string }>;
  resendVerificationCode: (email: string) => Promise<{ success: boolean; message?: string; devCode?: string; emailDeliveryError?: string; error?: string }>;
  
  // Assinatura da Academia ativa
  gymPlan: "gratis" | "essencial" | "pro" | "rede";
  hiresThisMonth: number;
  isFirstHireFreeUsed: boolean;
  
  // Tema Escuro / Claro
  isDarkMode: boolean;
  toggleDarkMode: () => void;
  
  // Ações de Disponibilidade e Precificação
  updateInstructorAvailability: (instructorId: string, availability: DayAvailability[]) => void;
  updateInstructorProfile: (instructorId: string, data: Partial<Instructor>) => void;
  updateGymPricing: (gymId: string, pricingRules: PricingRules) => void;
  
  // Ações de Proposta e Contratação (Valor Fixo)
  setRole: (role: "professor" | "academia") => void;
  createProposal: (shiftId: string, instructorId: string, rate?: number) => void;
  inviteInstructor: (shiftId: string, instructorId: string) => void;
  sendCounterProposal: (proposalId: string, counterRate: number, senderRole: "professor" | "academia") => void;
  acceptProposal: (proposalId: string) => { requiresSubscription: boolean; hasConflict?: boolean; conflictMessage?: string };
  rejectProposal: (proposalId: string) => void;
  updateGymProfile: (gymId: string, data: Partial<Gym>) => void;
  createShift: (shiftData: Omit<Shift, "id" | "status">) => void;
  createMultipleShifts: (shiftsData: Omit<Shift, "id" | "status">[]) => void;
  deleteShift: (shiftId: string, force?: boolean) => { success: boolean; error?: string };
  instructorCheckIn: (shiftId: string) => { success: boolean; message: string };
  gymValidateAttendance: (shiftId: string) => { success: boolean; error?: string };
  completeShift: (shiftId: string) => void;
  cancelShift: (shiftId: string, role: "professor" | "academia", reason: string, cancelledByName: string) => Promise<boolean>;
  toggleBlockDate: (instructorId: string, dateStr: string) => Promise<void>;
  submitInstructorReview: (
    shiftId: string,
    instructorId: string,
    rating: number,
    criteria: CriteriaBreakdown,
    badges: string[],
    wouldHireAgain: boolean,
    comment?: string
  ) => void;
  submitGymReview: (
    shiftId: string,
    gymId: string,
    rating: number,
    criteria: GymCriteriaBreakdown,
    badges: string[],
    wouldRecommend: boolean,
    comment?: string
  ) => void;
  subscribePlan: (plan: "essencial" | "pro" | "rede") => void;
  resetAll: () => void;
  
  // Controle de dados mock
  isMockDataEnabled: boolean;
  toggleMockData: (enabled?: boolean) => void;
  clearMockData: () => void;

  // Simulação Dev (avançar tempo)
  tickSimulationTime: (minutes: number) => void;
}

export const isMockShift = (s: any) => {
  if (!s || !s.id) return true;
  const idStr = String(s.id);
  if (/^shift-(cur|hist|fut|today|\d{1,2})(-.+)?$/.test(idStr)) return true;
  if (s.gymId === "gym-1" || s.gymId === "gym-2" || s.gymId === "gym-3") return true;
  if (s.gym?.name === "Academia Mova") return true;
  return false;
};

export const isMockProposal = (p: any) => {
  if (!p || !p.id) return true;
  const idStr = String(p.id);
  if (/^prop-\d{1,2}$/.test(idStr)) return true;
  if (p.shiftId && /^shift-(cur|hist|fut|today|\d{1,2})(-.+)?$/.test(String(p.shiftId))) return true;
  return false;
};

let syncInFlight: Promise<void> | null = null;

const SHIFT_REVIEWS_STORAGE_KEY = "trainermatch_shift_reviews";

type ShiftReviewsMap = Record<string, {
  instructorReview?: StoredShiftReview;
  gymReview?: StoredShiftReview;
}>;

function loadShiftReviewsMap(): ShiftReviewsMap {
  if (typeof window === "undefined") return {};
  try {
    const raw = localStorage.getItem(SHIFT_REVIEWS_STORAGE_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function saveShiftReviewToStorage(
  shiftId: string,
  side: "instructorReview" | "gymReview",
  review: StoredShiftReview
) {
  if (typeof window === "undefined") return;
  try {
    const map = loadShiftReviewsMap();
    map[shiftId] = {
      ...(map[shiftId] || {}),
      [side]: review
    };
    localStorage.setItem(SHIFT_REVIEWS_STORAGE_KEY, JSON.stringify(map));
  } catch {}
}

export const useAppStore = create<AppState>()(
  persist(
    (set, get) => ({
      isLoaded: false,
      isMockDataEnabled: false,
      gyms: [],
      instructors: [],
      shifts: [],
      proposals: [],

      isAuthenticated: false,
      userEmail: "",
      userName: "",
      currentRole: "professor",
      activeInstructorId: "",
      activeGymId: "",

      syncWithBackend: async () => {
        if (syncInFlight) return syncInFlight;
        syncInFlight = (async () => {
        try {
          // 1. Checa sessão do usuário
          let sessionUser: any = null;
          try {
            const meRes = await fetch("/api/auth/me", { cache: "no-store" });
            if (meRes.ok) {
              const meData = await meRes.json();
              if (meData.authenticated && meData.user) {
                sessionUser = meData.user;
              }
            }
          } catch (e) {
            console.warn("Sessão não recuperada:", e);
          }

          // 2. Busca academias, professores, turnos e propostas do banco
          const [gymsRes, instructorsRes, shiftsRes, proposalsRes] = await Promise.all([
            fetch("/api/gyms", { cache: "no-store" }).catch(() => null),
            fetch("/api/instructors", { cache: "no-store" }).catch(() => null),
            fetch("/api/shifts", { cache: "no-store" }).catch(() => null),
            fetch("/api/proposals", { cache: "no-store" }).catch(() => null)
          ]);

          const rawGyms = gymsRes && gymsRes.ok ? await gymsRes.json() : [];
          const rawInstructors = instructorsRes && instructorsRes.ok ? await instructorsRes.json() : [];
          const rawShifts = shiftsRes && shiftsRes.ok ? await shiftsRes.json() : [];
          const rawProposals = proposalsRes && proposalsRes.ok ? await proposalsRes.json() : [];

          const localInstructors = get().instructors || [];
          const localGyms = get().gyms || [];
          const localShifts = get().shifts || [];
          const localProposals = get().proposals || [];
          const reviewsMap = loadShiftReviewsMap();

          // Garante que todo turno possui maxRate, rate, title e data formatada válidos
          // e preserva avaliações persistidas localmente (academia -> professor e professor -> academia)
          const fetchedShifts: Shift[] = rawShifts.map((s: any) => {
            const rateVal = Number(s.maxRate ?? s.rate ?? 45);
            const locShift = localShifts.find((ls) => ls.id === s.id);
            const storedReviews = reviewsMap[s.id];

            const instReview = locShift?.instructorReview || storedReviews?.instructorReview;
            const instReviewed = Boolean(s.instructorReviewedByGym || locShift?.instructorReviewedByGym || instReview);
            const instReviewedAt = s.instructorReviewedAt || locShift?.instructorReviewedAt || instReview?.reviewedAt;

            const gReview = locShift?.gymReview || storedReviews?.gymReview;
            const gReviewed = Boolean(s.gymReviewedByInstructor || locShift?.gymReviewedByInstructor || gReview);
            const gReviewedAt = s.gymReviewedAt || locShift?.gymReviewedAt || gReview?.reviewedAt;

            return {
              ...s,
              rate: rateVal,
              maxRate: rateVal,
              title: s.title || `${s.modality || "Aula"} - Aula`,
              dateFormatted: s.dateFormatted || `${formatDateDDMMAAAA(s.date)} · ${s.startTime} – ${s.endTime}`,
              instructorReviewedByGym: instReviewed,
              instructorReviewedAt: instReviewedAt,
              instructorReview: instReview,
              gymReviewedByInstructor: gReviewed,
              gymReviewedAt: gReviewedAt,
              gymReview: gReview
            };
          });

          const isMockActive = get().isMockDataEnabled;

          const validFetchedShifts = fetchedShifts.filter((s) => isMockActive || !isMockShift(s));
          const validRawProposals = rawProposals.filter((p: any) => isMockActive || !isMockProposal(p));

          // Purga do storage local quaisquer turnos ou propostas mockadas legadas
          const validLocalShifts = localShifts.filter((s) => isMockActive || !isMockShift(s));
          const validLocalProposals = localProposals.filter((p) => isMockActive || !isMockProposal(p));

          // Sincronização estrita de turnos (sem fallbacks para dados fictícios)
          let shifts: Shift[] = [];
          if (shiftsRes && shiftsRes.ok) {
            shifts = validFetchedShifts;
            for (const loc of validLocalShifts) {
              const isOptimistic = String(loc.id).startsWith("shift-");
              const alreadyOnServer = shifts.some(
                (s) =>
                  s.id === loc.id ||
                  (isOptimistic &&
                    s.gymId === loc.gymId &&
                    s.date === loc.date &&
                    s.startTime === loc.startTime &&
                    s.endTime === loc.endTime)
              );
              if (!alreadyOnServer && !isOptimistic) {
                shifts.push(loc);
              }
            }
          } else {
            shifts = validLocalShifts;
          }

          // Sincronização estrita de propostas (sem fallbacks para dados fictícios)
          let proposals: Proposal[] = [];
          if (proposalsRes && proposalsRes.ok) {
            proposals = validRawProposals;
            for (const loc of validLocalProposals) {
              const isOptimistic = String(loc.id).startsWith("prop-");
              const alreadyOnServer = proposals.some(
                (p) =>
                  p.id === loc.id ||
                  (isOptimistic && p.shiftId === loc.shiftId && p.instructorId === loc.instructorId)
              );
              if (!alreadyOnServer && !isOptimistic) {
                proposals.push(loc);
              }
            }
          } else {
            proposals = validLocalProposals;
          }

          // Filtra instrutores ativos do banco
          const apiInstructors = rawInstructors.filter(
            (i: any) => !i.isDeleted && i.isActive !== false
          );

          // Mescla instrutores: API + local (preservando edições locais de perfil, foto e disponibilidade)
          let mergedInstructors = apiInstructors.length > 0 ? apiInstructors : (localInstructors.length > 0 ? localInstructors : MOCK_INSTRUCTORS);
          if (localInstructors.length > 0 && apiInstructors.length > 0) {
            mergedInstructors = apiInstructors.map((apiInst: any) => {
              const loc = localInstructors.find((li) => li.id === apiInst.id);
              if (!loc) return apiInst;
              return {
                ...apiInst,
                ...loc,
                // Prioriza os dados mais completos e recentes do servidor
                birthDate: apiInst.birthDate || loc.birthDate || "",
                displayName: apiInst.displayName || loc.displayName || apiInst.name,
                cnpj: apiInst.cnpj || loc.cnpj || "",
                availability: apiInst.availability && apiInst.availability.length > 0 ? apiInst.availability : (loc.availability || []),
                modalities: apiInst.modalities && apiInst.modalities.length > 0 ? apiInst.modalities : (loc.modalities || []),
                blockedDates: apiInst.blockedDates && apiInst.blockedDates.length > 0 ? apiInst.blockedDates : (loc.blockedDates || []),
                blockedDateSlots: apiInst.blockedDateSlots && apiInst.blockedDateSlots.length > 0 ? apiInst.blockedDateSlots : (loc.blockedDateSlots || []),
                offeredSlots: apiInst.offeredSlots && apiInst.offeredSlots.length > 0 ? apiInst.offeredSlots : (loc.offeredSlots || []),
                notificationsEnabled: apiInst.notificationsEnabled || loc.notificationsEnabled,
                avatar: loc.avatar || apiInst.avatar,
                phone: loc.phone || apiInst.phone,
                email: loc.email || apiInst.email,
                name: loc.name || apiInst.name,
                hourlyRate: loc.hourlyRate || apiInst.hourlyRate || 45
              };
            });
            for (const loc of localInstructors) {
              if (!mergedInstructors.some((m: any) => m.id === loc.id)) {
                mergedInstructors.push(loc);
              }
            }
          }

          // Mescla academias
          const apiGyms = rawGyms.filter((g: any) => !g.isDeleted);
          let mergedGyms = apiGyms.length > 0 ? apiGyms : (localGyms.length > 0 ? localGyms : MOCK_GYMS);
          if (localGyms.length > 0 && apiGyms.length > 0) {
            mergedGyms = apiGyms.map((apiG: any) => {
              const loc = localGyms.find((lg) => lg.id === apiG.id);
              return loc ? {
                ...apiG,
                ...loc,
                managerName: apiG.managerName || loc.managerName || "",
                managerPhone: apiG.managerPhone || loc.managerPhone || "",
                managerEmail: apiG.managerEmail || loc.managerEmail || "",
                managerRole: apiG.managerRole || loc.managerRole || "",
                modalities: apiG.modalities && apiG.modalities.length > 0 ? apiG.modalities : (loc.modalities || []),
                pricingRules: apiG.pricingRules || loc.pricingRules
              } : apiG;
            });
            for (const loc of localGyms) {
              if (!mergedGyms.some((m: any) => m.id === loc.id)) {
                mergedGyms.push(loc);
              }
            }
          }

          // Recupera cache local de emergência do usuário autenticado ou ativo
          let cachedGym: any = null;
          let cachedInstructor: any = null;
          try {
            if (typeof window !== "undefined") {
              const uId = sessionUser?.id;
              const instId = sessionUser?.instructor?.id || get().activeInstructorId;
              const storedI = (uId && localStorage.getItem(`trainermatch_instructor_cache_${uId}`)) ||
                              (instId && localStorage.getItem(`trainermatch_instructor_cache_${instId}`)) ||
                              localStorage.getItem("trainermatch_instructor_cache_active");
              if (storedI) cachedInstructor = JSON.parse(storedI);

              const gymId = sessionUser?.gym?.id || get().activeGymId;
              const storedG = (uId && localStorage.getItem(`trainermatch_gym_cache_${uId}`)) ||
                              (gymId && localStorage.getItem(`trainermatch_gym_cache_${gymId}`)) ||
                              localStorage.getItem("trainermatch_gym_cache_active");
              if (storedG) cachedGym = JSON.parse(storedG);
            }
          } catch (e) {}

          if (cachedInstructor) {
            const matchTargetId = sessionUser?.instructor?.id || cachedInstructor.id || get().activeInstructorId;
            mergedInstructors = mergedInstructors.map((i: any) =>
              i.id === matchTargetId ? { ...i, ...cachedInstructor } : i
            );
          }
          if (cachedGym && sessionUser?.gym?.id) {
            mergedGyms = mergedGyms.map((g: any) =>
              g.id === sessionUser.gym.id ? { ...g, ...cachedGym } : g
            );
          }

          if (sessionUser) {
            const userGymId = sessionUser.role === "academia" && sessionUser.gym?.id
              ? sessionUser.gym.id
              : (sessionUser.role === "academia" ? (get().activeGymId || (isMockActive ? mergedGyms[0]?.id : "") || "") : "");
            const userInstructorId = sessionUser.role === "professor" && sessionUser.instructor?.id
              ? sessionUser.instructor.id
              : (sessionUser.role === "professor" ? (get().activeInstructorId || (isMockActive ? mergedInstructors[0]?.id : "") || "") : "");

            if (sessionUser.instructor) {
              const instructorWithCache = cachedInstructor
                ? { ...sessionUser.instructor, ...cachedInstructor, id: sessionUser.instructor.id }
                : sessionUser.instructor;
              mergedInstructors = [
                instructorWithCache,
                ...mergedInstructors.filter((i: any) => i.id !== sessionUser.instructor.id)
              ];
            }
            if (sessionUser.gym) {
              const gymWithCache = cachedGym
                ? { ...sessionUser.gym, ...cachedGym, id: sessionUser.gym.id }
                : sessionUser.gym;
              mergedGyms = [
                gymWithCache,
                ...mergedGyms.filter((g: any) => g.id !== sessionUser.gym.id)
              ];
            }

            // sessionUser é a fonte de autoridade prioritária soberana
            const effectiveEmail = sessionUser.email || cachedInstructor?.email || cachedGym?.email || get().userEmail;
            const effectiveName = sessionUser.name || cachedInstructor?.name || cachedGym?.name || get().userName;

            set({
              isLoaded: true,
              isAuthenticated: true,
              userEmail: effectiveEmail,
              userName: effectiveName,
              currentRole: sessionUser.role,
              activeGymId: userGymId || get().activeGymId,
              activeInstructorId: userInstructorId || get().activeInstructorId,
              gymPlan: sessionUser.gym?.plan || get().gymPlan || "gratis",
              gyms: mergedGyms,
              instructors: mergedInstructors,
              shifts,
              proposals
            });
          } else {
            // Usuário sem sessão ativa no banco, preserva credenciais locais salvas no persist
            const currentInstId = get().activeInstructorId;
            const currentGymId = get().activeGymId;
            const effectiveInstructorId = currentInstId && currentInstId !== "inst-new" && mergedInstructors.some((i: any) => i.id === currentInstId)
              ? currentInstId
              : (mergedInstructors.length > 0 ? mergedInstructors[0].id : "inst-1");
            const effectiveGymId = currentGymId && currentGymId !== "gym-new" && mergedGyms.some((g: any) => g.id === currentGymId)
              ? currentGymId
              : (mergedGyms.length > 0 ? mergedGyms[0].id : "gym-1");
            set({
              isLoaded: true,
              activeInstructorId: effectiveInstructorId,
              activeGymId: effectiveGymId,
              gyms: mergedGyms,
              instructors: mergedInstructors,
              shifts,
              proposals
            });
          }
        } catch (err) {
          console.error("Erro ao sincronizar com backend:", err);
          set({ isLoaded: true });
        } finally {
          syncInFlight = null;
        }
        })();
        return syncInFlight;
      },

  login: async (email, passwordOrRole, maybeRole) => {
    try {
      let password = "••••••••";
      let role: "professor" | "academia" | undefined = undefined;

      if (maybeRole) {
        password = passwordOrRole || "12345qwe";
        role = maybeRole;
      } else if (passwordOrRole === "professor" || passwordOrRole === "academia") {
        role = passwordOrRole;
        password = "12345qwe";
      } else {
        password = passwordOrRole || "12345qwe";
      }

      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password, role })
      });

      const data = await res.json();
      if (!res.ok || !data.success) {
        if (data.requiresVerification) {
          return {
            success: false,
            requiresVerification: true,
            email: data.email,
            devCode: data.devCode,
            error: data.error || "Seu e-mail ainda não foi validado."
          };
        }
        return { success: false, error: data.error || "E-mail ou senha incorretos." };
      }

      const user = data.user;
      const userGymId = user.role === "academia" && user.gym?.id ? user.gym.id : "";
      const userInstructorId = user.role === "professor" && user.instructor?.id ? user.instructor.id : "";

      const updatedInstructors = user.instructor
        ? [user.instructor, ...get().instructors.filter((i) => i.id !== user.instructor.id)]
        : get().instructors;

      const updatedGyms = user.gym
        ? [user.gym, ...get().gyms.filter((g) => g.id !== user.gym.id)]
        : get().gyms;

      set({
        isAuthenticated: true,
        userEmail: user.email,
        userName: user.name,
        currentRole: user.role,
        activeGymId: userGymId,
        activeInstructorId: userInstructorId,
        gymPlan: user.gym?.plan || get().gymPlan,
        instructors: updatedInstructors,
        gyms: updatedGyms
      });

      try {
        if (typeof window !== "undefined") {
          if (user.instructor?.id) {
            localStorage.setItem(`trainermatch_instructor_cache_${user.instructor.id}`, JSON.stringify(user.instructor));
            localStorage.setItem("trainermatch_instructor_cache_active", JSON.stringify(user.instructor));
          }
          if (user.gym?.id) {
            localStorage.setItem(`trainermatch_gym_cache_${user.gym.id}`, JSON.stringify(user.gym));
            localStorage.setItem("trainermatch_gym_cache_active", JSON.stringify(user.gym));
          }
        }
      } catch (e) {}

      // Recarrega os dados completos do banco
      await get().syncWithBackend();

      return { success: true };
    } catch (e: any) {
      console.error("Erro no login:", e);
      return { success: false, error: e.message || "Falha na conexão com o servidor." };
    }
  },

  logout: async () => {
    try {
      await fetch("/api/auth/logout", { method: "POST" });
    } catch (e) {
      console.warn("Erro no logout:", e);
    }
    try {
      if (typeof window !== "undefined") {
        localStorage.removeItem("trainermatch_instructor_cache");
        localStorage.removeItem("trainermatch_gym_cache");
      }
    } catch (e) {}
    set({
      isAuthenticated: false,
      userEmail: "",
      userName: "",
      activeGymId: "",
      activeInstructorId: "",
      shifts: [],
      proposals: [],
      gyms: [],
      instructors: []
    });
  },

  deleteAccount: async () => {
    const activeInstructorId = get().activeInstructorId;
    const activeGymId = get().activeGymId;
    const currentName = get().userName;

    try {
      await fetch("/api/auth/delete-account", { method: "POST" });
    } catch (e) {
      console.warn("Erro ao excluir conta:", e);
    }
    try {
      localStorage.removeItem("trainermatch_onboarding_professor");
      localStorage.removeItem("trainermatch_onboarding_academia");
      localStorage.removeItem("trainermatch_instructor_cache");
    } catch (e) {}

    // Preserva histórico das aulas já realizadas/confirmadas mantendo o nome mas marcando usuário excluído
    const updatedShifts = get().shifts.map((s) => {
      if (s.confirmedInstructorId === activeInstructorId) {
        return {
          ...s,
          confirmedInstructorName: currentName || "Professor",
          confirmedInstructorId: undefined
        };
      }
      return s;
    });

    // Remove propostas pendentes ou associadas ao usuário que excluiu a conta
    const updatedProposals = get().proposals.filter((p) => {
      if (activeInstructorId && p.instructorId === activeInstructorId) return false;
      if (activeGymId && updatedShifts.find((s) => s.id === p.shiftId && s.gymId === activeGymId)) {
        return p.status !== "pendente";
      }
      return true;
    });

    const updatedInstructors = get().instructors.filter((i) => i.id !== activeInstructorId);

    set({
      isAuthenticated: false,
      userEmail: "",
      userName: "",
      activeGymId: "",
      activeInstructorId: "",
      shifts: updatedShifts,
      proposals: updatedProposals,
      instructors: updatedInstructors
    });
    return true;
  },

  registerUser: async ({ name, email, password, role, doc, crefOrCnpj, phone, logoOrAvatar }) => {
    try {
      const res = await fetch("/api/auth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name,
          email,
          password: password || "12345qwe",
          role,
          document: doc,
          crefOrCnpj,
          phone,
          logoOrAvatar
        })
      });

      const data = await res.json();
      if (!res.ok || !data.success) {
        return {
          success: false,
          code: data.code,
          email: data.email,
          error: data.error || "Erro ao realizar cadastro."
        };
      }

      // Se o backend exigir verificação de e-mail com código OTP
      if (data.requiresVerification) {
        return {
          success: true,
          requiresVerification: true,
          email: data.email,
          devCode: data.devCode,
          emailDeliveryError: data.emailDeliveryError
        };
      }

      // Se por algum motivo o backend já retornou o usuário diretamente
      const user = data.user;
      if (user) {
        const userGymId = user.role === "academia" && user.gym?.id ? user.gym.id : "";
        const userInstructorId = user.role === "professor" && user.instructor?.id ? user.instructor.id : "";

        const updatedInstructors = user.instructor
          ? [user.instructor, ...get().instructors.filter((i) => i.id !== user.instructor.id)]
          : get().instructors;

        const updatedGyms = user.gym
          ? [user.gym, ...get().gyms.filter((g) => g.id !== user.gym.id)]
          : get().gyms;

        set({
          isAuthenticated: true,
          userName: user.name,
          userEmail: user.email,
          currentRole: user.role,
          activeGymId: userGymId,
          activeInstructorId: userInstructorId,
          instructors: updatedInstructors,
          gyms: updatedGyms
        });

        await get().syncWithBackend();
      }

      return { success: true };
    } catch (e: any) {
      return { success: false, error: e.message || "Falha ao conectar ao servidor." };
    }
  },

  verifyEmail: async (email: string, code: string) => {
    try {
      const res = await fetch("/api/auth/verify-email", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, code })
      });

      const data = await res.json();
      if (!res.ok || !data.success) {
        return { success: false, error: data.error || "Código de verificação incorreto ou expirado." };
      }

      const user = data.user;
      if (!user) {
        return { success: false, error: "Dados do usuário não recebidos após validação." };
      }

      const userGymId = user.role === "academia" && user.gym?.id ? user.gym.id : "";
      const userInstructorId = user.role === "professor" && user.instructor?.id ? user.instructor.id : "";

      const updatedInstructors = user.instructor
        ? [user.instructor, ...get().instructors.filter((i) => i.id !== user.instructor.id)]
        : get().instructors;

      const updatedGyms = user.gym
        ? [user.gym, ...get().gyms.filter((g) => g.id !== user.gym.id)]
        : get().gyms;

      set({
        isAuthenticated: true,
        userName: user.name,
        userEmail: user.email,
        currentRole: user.role,
        activeGymId: userGymId,
        activeInstructorId: userInstructorId,
        gymPlan: user.gym?.plan || get().gymPlan,
        instructors: updatedInstructors,
        gyms: updatedGyms
      });

      await get().syncWithBackend();
      return { success: true };
    } catch (err: any) {
      return { success: false, error: err.message || "Erro de conexão ao validar e-mail." };
    }
  },

  resendVerificationCode: async (email: string) => {
    try {
      const res = await fetch("/api/auth/resend-code", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email })
      });

      const data = await res.json();
      if (!res.ok || !data.success) {
        return { success: false, error: data.error || "Erro ao reenviar código de verificação." };
      }

      return {
        success: true,
        message: data.message,
        devCode: data.devCode,
        emailDeliveryError: data.emailDeliveryError
      };
    } catch (err: any) {
      return { success: false, error: err.message || "Erro de conexão ao reenviar código." };
    }
  },

  gymPlan: "gratis",
  hiresThisMonth: 0,
  isFirstHireFreeUsed: false,

  isDarkMode: false,
  toggleDarkMode: () => set((state) => ({ isDarkMode: !state.isDarkMode })),

  setRole: (role) => set({ currentRole: role }),

  updateInstructorAvailability: (instructorId, availability) => {
    let targetId = instructorId || get().activeInstructorId;
    if (!targetId || targetId === "inst-new" || !get().instructors.some((i) => i.id === targetId)) {
      targetId = get().instructors.find((i) => i.id !== "inst-new")?.id || "inst-1";
    }
    if (!targetId) return;

    set((state) => ({
      activeInstructorId: targetId,
      instructors: state.instructors.map((inst) =>
        inst.id === targetId || inst.id === get().activeInstructorId ? { ...inst, availability } : inst
      )
    }));

    try {
      if (typeof window !== "undefined") {
        const cacheKey = `trainermatch_instructor_cache_${targetId}`;
        const stored = localStorage.getItem(cacheKey) || "{}";
        const parsed = JSON.parse(stored);
        localStorage.setItem(
          cacheKey,
          JSON.stringify({ ...parsed, availability, id: targetId })
        );
      }
    } catch (e) {}

    fetch(`/api/instructors/${targetId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ availability })
    })
      .then(async (res) => {
        if (res.ok) {
          const json = await res.json();
          if (json.instructor?.id) {
            set((state) => ({
              activeInstructorId: json.instructor.id,
              instructors: state.instructors.map((inst) =>
                inst.id === targetId || inst.id === json.instructor.id
                  ? { ...inst, ...json.instructor }
                  : inst
              )
            }));
          }
        }
      })
      .catch((err) => console.error("Erro ao persistir disponibilidade:", err));
  },

  updateInstructorProfile: (instructorId, data) => {
    let targetId = instructorId || get().activeInstructorId;
    if (!targetId || targetId === "inst-new") {
      targetId = get().instructors.find((i) => i.id !== "inst-new")?.id || "inst-1";
    }

    set((state) => {
      const exists = state.instructors.some((i) => i.id === targetId);
      const updatedInstructors = exists
        ? state.instructors.map((inst) =>
            inst.id === targetId || inst.id === get().activeInstructorId ? { ...inst, ...data } : inst
          )
        : [{ id: targetId, ...data } as any, ...state.instructors];
      return {
        activeInstructorId: targetId,
        instructors: updatedInstructors,
        ...(data.name ? { userName: data.name } : {}),
        ...(data.email ? { userEmail: data.email } : {})
      };
    });

    try {
      if (typeof window !== "undefined") {
        const cacheKey = `trainermatch_instructor_cache_${targetId}`;
        const stored = localStorage.getItem(cacheKey) || "{}";
        const parsed = JSON.parse(stored);
        const updatedCache = { ...parsed, ...data, id: targetId };
        localStorage.setItem(cacheKey, JSON.stringify(updatedCache));
        localStorage.setItem("trainermatch_instructor_cache_active", JSON.stringify(updatedCache));
      }
    } catch (e) {}

    fetch(`/api/instructors/${targetId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data)
    })
      .then(async (res) => {
        if (res.ok) {
          const json = await res.json();
          if (json.instructor) {
            set((state) => ({
              activeInstructorId: json.instructor.id,
              instructors: state.instructors.map((inst) =>
                inst.id === targetId || inst.id === json.instructor.id ? { ...inst, ...json.instructor } : inst
              )
            }));
          }
        } else {
          console.error("Erro ao atualizar instrutor no backend:", await res.text());
        }
      })
      .catch((err) => console.error("Erro ao persistir perfil de instrutor:", err));
  },

  updateGymPricing: (gymId, pricingRules) => {
    const targetId = gymId || get().activeGymId || (get().gyms[0]?.id || "");
    if (!targetId) return;

    set((state) => ({
      activeGymId: targetId,
      gyms: state.gyms.map((g) =>
        g.id === targetId ? { ...g, pricingRules } : g
      )
    }));

    fetch(`/api/gyms/${targetId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pricingRules })
    }).catch((err) => console.error("Erro ao persistir precificação da academia:", err));
  },

  createProposal: (shiftId, instructorId, rate) => {
    const shift = get().shifts.find((s) => s.id === shiftId);
    const fixedRate = rate !== undefined ? rate : (shift?.maxRate || 45);
    const newProposal: Proposal = {
      id: `prop-${Date.now()}`,
      shiftId,
      instructorId,
      proposedRate: fixedRate,
      status: "pendente",
      expiresInMinutes: 120,
      turn: "academia",
      type: "candidatura"
    };

    set((state) => ({
      proposals: [newProposal, ...state.proposals],
      shifts: state.shifts.map((s) =>
        s.id === shiftId ? { ...s, status: "negociando" } : s
      )
    }));

    fetch("/api/proposals", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        shiftId,
        instructorId,
        rate: fixedRate,
        senderRole: "professor"
      })
    }).catch((err) => console.error("Erro ao criar proposta no banco:", err));
  },

  inviteInstructor: (shiftId, instructorId) => {
    const shift = get().shifts.find((s) => s.id === shiftId);
    const fixedRate = shift?.maxRate || 45;
    const newProposal: Proposal = {
      id: `prop-${Date.now()}`,
      shiftId,
      instructorId,
      proposedRate: fixedRate,
      status: "pendente",
      expiresInMinutes: 120,
      turn: "professor",
      type: "convite"
    };

    set((state) => ({
      proposals: [newProposal, ...state.proposals],
      shifts: state.shifts.map((s) =>
        s.id === shiftId ? { ...s, status: "negociando" } : s
      )
    }));

    fetch("/api/proposals", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        shiftId,
        instructorId,
        rate: fixedRate,
        senderRole: "academia"
      })
    }).catch((err) => console.error("Erro ao enviar convite:", err));
  },

  sendCounterProposal: (proposalId, counterRate, senderRole) => {
    set((state) => ({
      proposals: state.proposals.map((p) => {
        if (p.id !== proposalId) return p;
        return {
          ...p,
          counterRate,
          status: "pendente",
          expiresInMinutes: 45,
          turn: senderRole === "professor" ? "academia" : "professor"
        };
      })
    }));

    fetch("/api/proposals", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "counter",
        proposalId,
        counterRate,
        senderRole
      })
    }).catch((err) => console.error("Erro ao registrar contraproposta:", err));
  },

  acceptProposal: (proposalId) => {
    const state = get();
    const proposal = state.proposals.find((p) => p.id === proposalId);
    if (!proposal) return { requiresSubscription: false, hasConflict: false };

    // Validar conflito de agenda e deslocamento antes de aceitar
    const targetShift = state.shifts.find((s) => s.id === proposal.shiftId);
    if (targetShift) {
      const conflict = checkInstructorShiftConflict(
        proposal.instructorId,
        targetShift,
        state.shifts,
        state.gyms
      );
      if (conflict.hasConflict) {
        return {
          requiresSubscription: false,
          hasConflict: true,
          conflictMessage: conflict.conflictMessage
        };
      }

      const instructor = state.instructors.find((i) => i.id === proposal.instructorId);
      const externalConflict = checkExternalWorkConflict(
        instructor,
        targetShift.date,
        targetShift.startTime,
        targetShift.endTime
      );
      if (externalConflict.hasConflict) {
        return {
          requiresSubscription: false,
          hasConflict: true,
          conflictMessage: externalConflict.conflictMessage
        };
      }
    }

    // Regra de Negócio: Se a academia ainda está no plano grátis e JÁ usou o teste grátis (1ª contratação)
    if (state.gymPlan === "gratis" && state.isFirstHireFreeUsed) {
      return { requiresSubscription: true, hasConflict: false };
    }

    const agreedRate = proposal.counterRate || proposal.proposedRate;

    set((s) => ({
      isFirstHireFreeUsed: true,
      hiresThisMonth: s.hiresThisMonth + 1,
      proposals: s.proposals.map((p) => {
        if (p.id === proposalId) return { ...p, status: "aceita" };
        if (p.shiftId === proposal.shiftId && p.status === "pendente") {
          return { ...p, status: "recusada" };
        }
        return p;
      }),
      shifts: s.shifts.map((shift) =>
        shift.id === proposal.shiftId
          ? {
              ...shift,
              status: "confirmado",
              confirmedInstructorId: proposal.instructorId,
              agreedRate
            }
          : shift
      )
    }));

    fetch("/api/proposals", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "accept", proposalId })
    }).catch((err) => console.error("Erro ao aceitar proposta no banco:", err));

    return { requiresSubscription: false, hasConflict: false };
  },

  instructorCheckIn: (shiftId) => {
    const shift = get().shifts.find((s) => s.id === shiftId);
    if (!shift) {
      return { success: false, message: "Turno não encontrado." };
    }

    const eligibility = checkCheckInEligibility(shift.date, shift.startTime, shift.endTime);
    if (!eligibility.canCheckIn) {
      return { success: false, message: eligibility.message };
    }

    const checkInTime = new Date().toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });

    set((state) => ({
      shifts: state.shifts.map((s) =>
        s.id === shiftId
          ? {
              ...s,
              instructorCheckInAt: checkInTime
            }
          : s
      )
    }));

    fetch(`/api/shifts/${shiftId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ instructorCheckInAt: new Date().toISOString() })
    }).catch((err) => console.error("Erro ao salvar check-in:", err));

    return { success: true, message: `Presença confirmada com sucesso às ${checkInTime}!` };
  },

  gymValidateAttendance: (shiftId) => {
    const shift = get().shifts.find((s) => s.id === shiftId);
    if (!shift) {
      return { success: false, error: "Turno não encontrado." };
    }

    const eligibility = checkGymValidationEligibility(shift.date, shift.startTime);
    if (!eligibility.canValidate) {
      return { success: false, error: eligibility.message };
    }

    set((state) => ({
      shifts: state.shifts.map((s) =>
        s.id === shiftId
          ? {
              ...s,
              status: "realizada" as const,
              gymValidationAt: new Date().toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" }),
              completedAt: new Date().toISOString()
            }
          : s
      )
    }));

    fetch(`/api/shifts/${shiftId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        status: "realizada",
        gymValidatedAt: new Date().toISOString(),
        completedAt: new Date().toISOString()
      })
    }).catch((err) => console.error("Erro ao validar presença:", err));

    return { success: true };
  },

  completeShift: (shiftId) => {
    set((state) => ({
      shifts: state.shifts.map((s) =>
        s.id === shiftId
          ? {
              ...s,
              status: "realizada" as const,
              completedAt: new Date().toISOString()
            }
          : s
      )
    }));

    fetch(`/api/shifts/${shiftId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        status: "realizada",
        completedAt: new Date().toISOString()
      })
    }).catch((err) => console.error("Erro ao completar turno:", err));
  },

  cancelShift: async (shiftId, role, reason, cancelledByName) => {
    const cancelledAt = new Date().toISOString();
    set((state) => ({
      shifts: state.shifts.map((s) =>
        s.id === shiftId
          ? {
              ...s,
              status: "cancelado" as const,
              cancelledBy: role,
              cancelledByName: cancelledByName,
              cancellationReason: reason,
              cancelledAt: cancelledAt
            }
          : s
      )
    }));

    try {
      await fetch(`/api/shifts/${shiftId}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          status: "cancelado",
          cancelledBy: role,
          cancelledByName: cancelledByName,
          cancellationReason: reason,
          cancelledAt: cancelledAt
        })
      });
      return true;
    } catch (err) {
      console.error("Erro ao cancelar aula:", err);
      return false;
    }
  },

  toggleBlockDate: async (instructorId, dateStr) => {
    let newBlockedDates: string[] = [];
    set((state) => {
      const inst = state.instructors.find((i) => i.id === instructorId);
      const current = inst?.blockedDates || [];
      newBlockedDates = current.includes(dateStr)
        ? current.filter((d) => d !== dateStr)
        : [...current, dateStr];

      return {
        instructors: state.instructors.map((i) =>
          i.id === instructorId ? { ...i, blockedDates: newBlockedDates } : i
        )
      };
    });

    try {
      await fetch(`/api/instructors/${instructorId}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ blockedDates: newBlockedDates })
      });
    } catch (err) {
      console.error("Erro ao atualizar data bloqueada:", err);
    }
  },

  submitInstructorReview: (shiftId, instructorId, rating, criteria, badges, wouldHireAgain, comment) => {
    const existingShift = get().shifts.find((s) => s.id === shiftId);
    const isEdit = Boolean(existingShift?.instructorReviewedByGym);
    const prevReview = existingShift?.instructorReview;
    const originalReviewedAt = existingShift?.instructorReviewedAt || prevReview?.reviewedAt || new Date().toISOString();

    if (isEdit && existingShift?.instructorReviewedAt && !canEditReview(true, existingShift.instructorReviewedAt).canEdit) {
      return;
    }

    const nowIso = new Date().toISOString();
    const storedReview: StoredShiftReview = {
      rating,
      criteria,
      badges,
      recommend: wouldHireAgain,
      comment,
      reviewedAt: originalReviewedAt,
      updatedAt: isEdit ? nowIso : undefined
    };

    saveShiftReviewToStorage(shiftId, "instructorReview", storedReview);

    set((state) => {
      const updatedInstructors = state.instructors.map((inst) => {
        if (inst.id !== instructorId) return inst;
        const count = inst.ratingCount || 0;
        const oldCriteria = inst.criteria || {
          pontualidade: inst.rating || 5.0,
          tecnica: inst.rating || 5.0,
          postura: inst.rating || 5.0
        };

        let newCount = count;
        let newCriteria: CriteriaBreakdown;
        let newHireAgainRate = inst.wouldHireAgainRate ?? 100;

        if (isEdit && prevReview && count > 0) {
          const prevCrit = prevReview.criteria as CriteriaBreakdown;
          const clamp = (v: number) => Math.max(1, Math.min(5, Number(v.toFixed(1))));
          newCriteria = {
            pontualidade: clamp((oldCriteria.pontualidade * count - (prevCrit.pontualidade ?? criteria.pontualidade) + criteria.pontualidade) / count),
            tecnica: clamp((oldCriteria.tecnica * count - (prevCrit.tecnica ?? criteria.tecnica) + criteria.tecnica) / count),
            postura: clamp((oldCriteria.postura * count - (prevCrit.postura ?? criteria.postura) + criteria.postura) / count)
          };
          const currentPositives = Math.round(((inst.wouldHireAgainRate ?? 100) / 100) * count);
          const deltaPos = (wouldHireAgain ? 1 : 0) - (prevReview.recommend ? 1 : 0);
          newHireAgainRate = Math.max(0, Math.min(100, Math.round(((currentPositives + deltaPos) / count) * 100)));
        } else {
          newCount = count + 1;
          newCriteria = {
            pontualidade: Number(((oldCriteria.pontualidade * count + criteria.pontualidade) / newCount).toFixed(1)),
            tecnica: Number(((oldCriteria.tecnica * count + criteria.tecnica) / newCount).toFixed(1)),
            postura: Number(((oldCriteria.postura * count + criteria.postura) / newCount).toFixed(1))
          };
          const currentPositives = Math.round(((inst.wouldHireAgainRate ?? 100) / 100) * count);
          const newPositives = currentPositives + (wouldHireAgain ? 1 : 0);
          newHireAgainRate = Math.round((newPositives / newCount) * 100);
        }

        const newRating = Number(((newCriteria.pontualidade + newCriteria.tecnica + newCriteria.postura) / 3).toFixed(1));
        const existingBadges = inst.badges || [];
        const mergedBadges = Array.from(new Set([...existingBadges, ...badges]));

        return {
          ...inst,
          rating: newRating,
          ratingCount: newCount,
          criteria: newCriteria,
          badges: mergedBadges,
          wouldHireAgainRate: newHireAgainRate
        };
      });

      const updatedShifts = state.shifts.map((s) =>
        s.id === shiftId
          ? {
              ...s,
              instructorReviewedByGym: true,
              instructorReviewedAt: originalReviewedAt,
              instructorReview: storedReview
            }
          : s
      );

      return {
        instructors: updatedInstructors,
        shifts: updatedShifts
      };
    });

    fetch(`/api/shifts/${shiftId}/review-instructor`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ instructorId, rating, criteria, badges, wouldHireAgain, comment })
    }).catch((err) => console.warn("Erro ao salvar avaliação do professor no backend:", err));
  },

  submitGymReview: (shiftId, gymId, rating, criteria, badges, wouldRecommend, comment) => {
    const existingShift = get().shifts.find((s) => s.id === shiftId);
    const isEdit = Boolean(existingShift?.gymReviewedByInstructor);
    const prevReview = existingShift?.gymReview;
    const originalReviewedAt = existingShift?.gymReviewedAt || prevReview?.reviewedAt || new Date().toISOString();

    if (isEdit && existingShift?.gymReviewedAt && !canEditReview(true, existingShift.gymReviewedAt).canEdit) {
      return;
    }

    const nowIso = new Date().toISOString();
    const storedReview: StoredShiftReview = {
      rating,
      criteria,
      badges,
      recommend: wouldRecommend,
      comment,
      reviewedAt: originalReviewedAt,
      updatedAt: isEdit ? nowIso : undefined
    };

    saveShiftReviewToStorage(shiftId, "gymReview", storedReview);

    set((state) => {
      const updatedGyms = state.gyms.map((gym) => {
        if (gym.id !== gymId) return gym;
        const count = gym.ratingCount || 0;
        const oldCriteria = gym.criteria || {
          recepcao: gym.rating || 5.0,
          estrutura: gym.rating || 5.0,
          pagamento: gym.rating || 5.0
        };

        let newCount = count;
        let newCriteria: GymCriteriaBreakdown;
        let newRecommendRate = gym.wouldRecommendRate ?? 100;

        if (isEdit && prevReview && count > 0) {
          const prevCrit = prevReview.criteria as GymCriteriaBreakdown;
          const clamp = (v: number) => Math.max(1, Math.min(5, Number(v.toFixed(1))));
          newCriteria = {
            recepcao: clamp((oldCriteria.recepcao * count - (prevCrit.recepcao ?? criteria.recepcao) + criteria.recepcao) / count),
            estrutura: clamp((oldCriteria.estrutura * count - (prevCrit.estrutura ?? criteria.estrutura) + criteria.estrutura) / count),
            pagamento: clamp((oldCriteria.pagamento * count - (prevCrit.pagamento ?? criteria.pagamento) + criteria.pagamento) / count)
          };
          const currentPositives = Math.round(((gym.wouldRecommendRate ?? 100) / 100) * count);
          const deltaPos = (wouldRecommend ? 1 : 0) - (prevReview.recommend ? 1 : 0);
          newRecommendRate = Math.max(0, Math.min(100, Math.round(((currentPositives + deltaPos) / count) * 100)));
        } else {
          newCount = count + 1;
          newCriteria = {
            recepcao: Number(((oldCriteria.recepcao * count + criteria.recepcao) / newCount).toFixed(1)),
            estrutura: Number(((oldCriteria.estrutura * count + criteria.estrutura) / newCount).toFixed(1)),
            pagamento: Number(((oldCriteria.pagamento * count + criteria.pagamento) / newCount).toFixed(1))
          };
          const currentPositives = Math.round(((gym.wouldRecommendRate ?? 100) / 100) * count);
          const newPositives = currentPositives + (wouldRecommend ? 1 : 0);
          newRecommendRate = Math.round((newPositives / newCount) * 100);
        }

        const newRating = Number(((newCriteria.recepcao + newCriteria.estrutura + newCriteria.pagamento) / 3).toFixed(1));
        const existingBadges = gym.badges || [];
        const mergedBadges = Array.from(new Set([...existingBadges, ...badges]));

        return {
          ...gym,
          rating: newRating,
          ratingCount: newCount,
          criteria: newCriteria,
          badges: mergedBadges,
          wouldRecommendRate: newRecommendRate
        };
      });

      const updatedShifts = state.shifts.map((s) =>
        s.id === shiftId
          ? {
              ...s,
              gymReviewedByInstructor: true,
              gymReviewedAt: originalReviewedAt,
              gymReview: storedReview
            }
          : s
      );

      return {
        gyms: updatedGyms,
        shifts: updatedShifts
      };
    });

    fetch(`/api/shifts/${shiftId}/review-gym`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ gymId, rating, criteria, badges, wouldRecommend, comment })
    }).catch((err) => console.warn("Erro ao salvar avaliação da academia no backend:", err));
  },

  rejectProposal: (proposalId) => {
    set((state) => {
      const proposal = state.proposals.find((p) => p.id === proposalId);
      const updatedProposals = state.proposals.map((p) =>
        p.id === proposalId ? { ...p, status: "recusada" as const } : p
      );
      const updatedShifts = state.shifts.map((s) => {
        if (proposal && s.id === proposal.shiftId && s.status === "negociando") {
          const hasOtherActive = updatedProposals.some(
            (p) => p.shiftId === s.id && p.id !== proposalId && p.status === "pendente"
          );
          if (!hasOtherActive) {
            return { ...s, status: "aberto" as const };
          }
        }
        return s;
      });

      return {
        proposals: updatedProposals,
        shifts: updatedShifts
      };
    });

    fetch("/api/proposals", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "reject", proposalId })
    }).catch((err) => console.error("Erro ao recusar proposta:", err));
  },

  updateGymProfile: (gymId, data) => {
    let targetId = gymId || get().activeGymId;
    if (!targetId || targetId === "gym-new") {
      targetId = get().gyms.find((g) => g.id !== "gym-new")?.id || "gym-1";
    }

    set((state) => {
      const exists = state.gyms.some((g) => g.id === targetId);
      const updatedGyms = exists
        ? state.gyms.map((g) => (g.id === targetId || g.id === get().activeGymId ? { ...g, ...data } : g))
        : [{ id: targetId, ...data } as any, ...state.gyms];
      return {
        activeGymId: targetId,
        gyms: updatedGyms,
        ...(data.name ? { userName: data.name } : {}),
        ...(data.email ? { userEmail: data.email } : {})
      };
    });

    try {
      if (typeof window !== "undefined") {
        const cacheKey = `trainermatch_gym_cache_${targetId}`;
        const stored = localStorage.getItem(cacheKey) || "{}";
        const parsed = JSON.parse(stored);
        localStorage.setItem(cacheKey, JSON.stringify({ ...parsed, ...data, id: targetId }));
        localStorage.setItem("trainermatch_gym_cache_active", JSON.stringify({ ...parsed, ...data, id: targetId }));
      }
    } catch (e) {}

    fetch(`/api/gyms/${targetId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data)
    })
      .then(async (res) => {
        if (res.ok) {
          const json = await res.json();
          if (json.gym) {
            set((state) => ({
              activeGymId: json.gym.id,
              gyms: state.gyms.map((g) => (g.id === targetId || g.id === json.gym.id ? { ...g, ...json.gym } : g)),
              ...(json.gym.name ? { userName: json.gym.name } : {}),
              ...(json.gym.email ? { userEmail: json.gym.email } : {})
            }));
          }
        } else {
          console.error("Erro ao atualizar academia no backend:", await res.text());
        }
      })
      .catch((err) => console.error("Erro ao persistir perfil de academia:", err));
  },

  createShift: (shiftData) => {
    const validGymId = shiftData.gymId || get().activeGymId || (get().gyms[0]?.id || "gym-1");
    const rateVal = Number(shiftData.maxRate ?? (shiftData as any).rate ?? 45);
    const newShift: Shift = {
      ...shiftData,
      gymId: validGymId,
      rate: rateVal,
      maxRate: rateVal,
      id: `shift-${Date.now()}`,
      status: "aberto"
    };
    set((state) => ({ shifts: [newShift, ...state.shifts] }));

    fetch("/api/shifts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ shift: { ...shiftData, gymId: validGymId, rate: rateVal, maxRate: rateVal } })
    }).catch((err) => console.error("Erro ao criar turno no banco:", err));
  },

  createMultipleShifts: (shiftsData) => {
    const baseTimestamp = Date.now();
    const fallbackGymId = get().activeGymId || (get().gyms[0]?.id || "gym-1");
    const newShifts: Shift[] = shiftsData.map((data, index) => {
      const validGymId = data.gymId || fallbackGymId;
      const rateVal = Number(data.maxRate ?? (data as any).rate ?? 45);
      return {
        ...data,
        gymId: validGymId,
        rate: rateVal,
        maxRate: rateVal,
        id: `shift-${baseTimestamp}-${index}`,
        status: "aberto"
      };
    });
    set((state) => ({ shifts: [...newShifts, ...state.shifts] }));

    fetch("/api/shifts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        shifts: shiftsData.map((d) => {
          const validGymId = d.gymId || fallbackGymId;
          const rateVal = Number(d.maxRate ?? (d as any).rate ?? 45);
          return { ...d, gymId: validGymId, rate: rateVal, maxRate: rateVal };
        })
      })
    }).catch((err) => console.error("Erro ao cadastrar múltiplos turnos:", err));
  },

  deleteShift: (shiftId, force) => {
    const shift = get().shifts.find((s) => s.id === shiftId);
    if (!shift) {
      return { success: false, error: "Horário não encontrado." };
    }

    const confirmedInst = get().instructors.find((i) => i.id === shift.confirmedInstructorId);
    const hasActiveContract = (shift.status === "confirmado") &&
      !!confirmedInst && !confirmedInst.isDeleted && (confirmedInst as any).isActive !== false;

    // Apenas impede a exclusão se houver um professor ativo contratado com aula no futuro e não for force
    if (!force && hasActiveContract && canCancelShift(shift).canCancel) {
      return {
        success: false,
        error: "Não é possível excluir este horário pois já existe um professor contratado. Utilize a opção 'Cancelar Aula Contratada' primeiro."
      };
    }

    set((state) => ({
      shifts: state.shifts.filter((s) => s.id !== shiftId),
      proposals: state.proposals.filter((p) => p.shiftId !== shiftId)
    }));

    fetch(`/api/shifts/${shiftId}`, {
      method: "DELETE"
    }).catch((err) => console.error("Erro ao excluir turno no banco:", err));

    return { success: true };
  },

  subscribePlan: (plan) => {
    set({ gymPlan: plan });
    const gymId = get().activeGymId;
    if (gymId) {
      fetch(`/api/gyms/${gymId}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ plan })
      }).catch((err) => console.error("Erro ao atualizar plano:", err));
    }
  },

  resetAll: () => {
    get().syncWithBackend();
  },

  toggleMockData: (enabled?: boolean) => {
    const nextVal = enabled !== undefined ? enabled : !get().isMockDataEnabled;
    set({ isMockDataEnabled: nextVal });
    if (!nextVal) {
      get().clearMockData();
    }
    get().syncWithBackend();
  },

  clearMockData: () => {
    set((state) => ({
      shifts: state.shifts.filter((s) => !isMockShift(s)),
      proposals: state.proposals.filter((p) => !isMockProposal(p)),
      gyms: state.gyms.filter((g) => g.id !== "gym-1" && g.id !== "gym-2" && g.id !== "gym-3" && g.name !== "Academia Mova"),
      instructors: state.instructors.filter((i) => i.id !== "inst-1" && i.id !== "inst-2" && i.name !== "Lucas Ferreira")
    }));
  },

  tickSimulationTime: (minutes) => {
    set((state) => ({
      proposals: state.proposals.map((p) => {
        if (p.status === "aceita" || p.status === "recusada") return p;
        const newTime = p.expiresInMinutes - minutes;
        return {
          ...p,
          expiresInMinutes: Math.max(0, newTime),
          status: newTime <= 0 ? "expirada" : p.status
        };
      })
    }));
  }
}),
    {
      name: "trainermatch-session-v3",
      storage: safeStorage,
      partialize: (state) => ({
        activeInstructorId: state.activeInstructorId,
        activeGymId: state.activeGymId,
        userEmail: state.userEmail,
        userName: state.userName,
        isAuthenticated: state.isAuthenticated,
        currentRole: state.currentRole,
        gymPlan: state.gymPlan,
        isDarkMode: state.isDarkMode,
        isMockDataEnabled: state.isMockDataEnabled
      })
    }
  )
);

