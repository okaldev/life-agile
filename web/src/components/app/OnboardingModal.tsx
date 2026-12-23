// First-run 3-step onboarding wizard + reusable FeatureTogglesList shared with Ayarlar > Özellikler.
import type { UiFeatures } from "@shared/types.ts";
import { ArrowRight, Cake, CalendarDays, CircleCheck, Coffee, Repeat, Sparkles, Timer } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import { api } from "@/lib/api";
import { useStore } from "@/lib/store";

export const FEATURE_META: { key: keyof UiFeatures; label: string; hint: string; icon: typeof Timer }[] = [
  { key: "focus", label: "Odak oturumları", hint: "Zamanlayıcı, mola takibi ve odak analizi (Zaman sayfası).", icon: Timer },
  { key: "habits", label: "İyi ve kötü alışkanlıklar", hint: "Takvimde alışkanlık kaydı, seri ve haftalık hedefler.", icon: CircleCheck },
  { key: "recurring", label: "Tekrarlayan sorumluluklar", hint: "Her hafta veya ay otomatik oluşan görevler.", icon: Repeat },
  { key: "ordinary", label: "Günlük işler", hint: "Yemek, hazırlık gibi eforsuz günlük akış kayıtları.", icon: Coffee },
  { key: "birthdays", label: "Doğum günleri", hint: "Takvim ve Bugün ekranlarında doğum günü rozetleri.", icon: Cake },
];

export function FeatureTogglesList({
  value,
  onChange,
}: {
  value: UiFeatures;
  onChange: (patch: Partial<UiFeatures>) => void;
}) {
  return (
    <div className="divide-y rounded-lg border bg-card">
      {FEATURE_META.map((f) => {
        const Icon = f.icon;
        return (
          <label key={f.key} className="flex cursor-pointer items-center gap-3 px-3.5 py-3">
            <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted/70 text-muted-foreground">
              <Icon className="size-4" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-medium">{f.label}</span>
              <span className="block text-xs text-muted-foreground">{f.hint}</span>
            </span>
            <Switch checked={value[f.key]} onCheckedChange={(checked) => onChange({ [f.key]: checked })} />
          </label>
        );
      })}
    </div>
  );
}

export function OnboardingModal() {
  const { state, dispatch } = useStore();
  const [step, setStep] = useState(0);
  const [features, setFeatures] = useState<UiFeatures>(state.uiFeatures);
  const [busy, setBusy] = useState(false);

  if (!state.ready || state.onboarded) return null;

  const finish = async (saveFeatures: UiFeatures) => {
    setBusy(true);
    try {
      const res = await api.put<{ uiFeatures: UiFeatures; onboarded: boolean }>("/api/me/ui-prefs", {
        features: saveFeatures,
        onboarded: true,
      });
      dispatch({ type: "uiPrefs", uiFeatures: res.uiFeatures, onboarded: res.onboarded });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={() => {}}>
      <DialogContent className="gap-0 p-0 sm:max-w-lg" onEscapeKeyDown={(e) => e.preventDefault()} onPointerDownOutside={(e) => e.preventDefault()}>
        <DialogHeader className="border-b p-5">
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <span>Adım {step + 1} / 3</span>
          </div>
          <DialogTitle className="flex items-center gap-2 text-lg">
            {step === 0 && (
              <>
                <CalendarDays className="size-5 text-primary" /> Lagile'e hoş geldin
              </>
            )}
            {step === 1 && (
              <>
                <Sparkles className="size-5 text-amber-500" /> Kullanacağın özellikleri seç
              </>
            )}
            {step === 2 && "Hazırsın!"}
          </DialogTitle>
          <DialogDescription>
            {step === 0 && "Hayatını ve haftalık planını sade bir takvim üzerinde düzenle."}
            {step === 1 && "İstemediğin modülleri kapatarak arayüzü sadeleştirebilirsin. Sonradan Ayarlar'dan değişir."}
            {step === 2 && "Hemen Bugün veya Takvim ekranından planlamaya başlayabilirsin."}
          </DialogDescription>
        </DialogHeader>

        <div className="p-5">
          {step === 0 && (
            <ul className="space-y-3 text-sm">
              <li className="rounded-lg border p-3">
                <p className="font-medium">Haftanı planla</p>
                <p className="text-xs text-muted-foreground">Yapılacakları seç, eforunu belirle ve haftana yerleştir.</p>
              </li>
              <li className="rounded-lg border p-3">
                <p className="font-medium">Takvim ve Bugün</p>
                <p className="text-xs text-muted-foreground">Görevleri saatlere sürükle, saati geçenleri tek tıkla işaretle.</p>
              </li>
              <li className="rounded-lg border p-3">
                <p className="font-medium">Kişisel veya ortak</p>
                <p className="text-xs text-muted-foreground">İster tek başına ister partnerin veya ekibinle aynı haftayı yönet.</p>
              </li>
            </ul>
          )}

          {step === 1 && (
            <FeatureTogglesList
              value={features}
              onChange={(patch) => setFeatures((prev) => ({ ...prev, ...patch }))}
            />
          )}

          {step === 2 && (
            <div className="space-y-3 rounded-lg border bg-muted/30 p-4 text-sm">
              <p className="font-medium">Seçimlerin kaydedilecek.</p>
              <p className="text-xs text-muted-foreground">
                Kapatılan özellikler yalnızca senin arayüzünden gizlenir; aynı gruptaki diğer kişilerin takvime eklediği kayıtları etkilemez.
              </p>
            </div>
          )}
        </div>

        <DialogFooter className="flex-row justify-between border-t p-4 sm:justify-between">
          <Button type="button" variant="ghost" disabled={busy} onClick={() => void finish(state.uiFeatures)}>
            Atla
          </Button>
          <div className="flex gap-2">
            {step > 0 && (
              <Button type="button" variant="outline" disabled={busy} onClick={() => setStep(step - 1)}>
                Geri
              </Button>
            )}
            {step < 2 ? (
              <Button type="button" onClick={() => setStep(step + 1)}>
                Devam <ArrowRight className="size-4" />
              </Button>
            ) : (
              <Button type="button" disabled={busy} onClick={() => void finish(features)}>
                Başla
              </Button>
            )}
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
