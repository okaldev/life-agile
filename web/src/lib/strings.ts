// Turkish UI strings that are used in more than one place.
import type { PlanningStep, RetroKind, TaskStatus } from "@shared/types.ts";

export const STATUS_LABEL: Record<TaskStatus, string> = {
  todo: "Yapılacak",
  in_progress: "Devam ediyor",
  done: "Tamamlandı",
};

export const PRIORITY_LABEL = ["Yok", "Düşük", "Yüksek", "Acil"];

export const STEP_LABEL: Record<PlanningStep, string> = {
  retro: "Retro",
  grooming: "Grooming",
  estimation: "Estimation",
  start: "Kaydet",
};

export const RETRO_LABEL: Record<RetroKind, string> = {
  good: "İyi giden",
  bad: "Kötü giden",
  try: "Aksiyonlar",
};

export const PAGE_LABEL: Record<string, string> = {
  work: "Takvim",
  board: "Board",
  calendar: "Hafta",
  today: "Bugün",
  backlog: "Backlog",
  recurring: "Tekrarlayanlar",
  epics: "Epikler",
  vision: "Vision Board",
  planning: "Planlama",
  dashboard: "Dashboard",
  time: "Zaman",
  settings: "Ayarlar",
};

export const WEEKDAY_SHORT = ["Pzt", "Sal", "Çar", "Per", "Cum", "Cmt", "Paz"];
export const WEEKDAY_LONG = ["Pazartesi", "Salı", "Çarşamba", "Perşembe", "Cuma", "Cumartesi", "Pazar"];

export const INTERRUPT_LABEL: Record<string, string> = {
  phone: "Telefon",
  person: "Biri geldi",
  urgent: "Acil iş",
  other: "Diğer",
};

export const OUTCOME_LABEL: Record<string, string> = {
  done: "Tamamlandı",
  progress: "İlerledi",
};

export const FOCUS_PHASE_LABEL: Record<string, string> = {
  work: "Çalışıyor",
  break: "Molada",
  interrupted: "Kesinti",
  review: "Değerlendirme bekliyor",
};

export const BREAK_CATEGORY_LABEL: Record<string, string> = {
  move: "Hareket",
  rest: "Dinlenme",
  food: "Yemek / su",
  screen: "Ekran / medya",
  hobby: "Hobi",
  social: "İnsanlarla",
  other: "Diğer",
};

export const RETRY_LABEL = "Tekrar dene";
export const BOOTSTRAP_ERROR_TITLE = "Veriler yüklenemedi.";
export const WEEK_ERROR_TITLE = "Aktif hafta yüklenemedi.";
export const GENERIC_LOAD_ERROR = "Bağlantı kurulamadı. Tekrar deneyin.";
