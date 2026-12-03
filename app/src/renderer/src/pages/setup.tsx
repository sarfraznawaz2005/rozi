import { ArrowLeft, ArrowRight, Check, Globe, ImageOff, Landmark, Smartphone, Sparkles, Wallet, type LucideIcon } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { PcChecks } from '@renderer/components/pc-checks';
import { Button } from '@renderer/components/ui/button';
import { Combobox } from '@renderer/components/ui/combobox';
import { confirm } from '@renderer/components/ui/confirm';
import { Card, CardContent } from '@renderer/components/ui/primitives';
import { Switch } from '@renderer/components/ui/switch';
import { errorText } from '@renderer/lib/ipc';
import { cn } from '@renderer/lib/utils';
import { useSetup } from '@renderer/stores/setup';
import { codeOf, COUNTRY_NAMES, nameOf, PAYONEER_CONFIRM } from '@renderer/lib/countries';
import { DEFAULT_AI_IMAGES, DEFAULT_PAYOUT, type Country, type PayoutMethods } from '@shared/ipc/setup';

const STEPS = ['Country', 'Payouts', 'AI images', 'AI provider', 'This PC'] as const;

function Row({ icon: Icon, title, text, children }: { icon: LucideIcon; title: string; text: ReactNode; children?: ReactNode }) {
  return (
    <div className="flex items-start gap-3 rounded-xl border bg-card p-4">
      <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-primary-soft text-primary-soft-foreground">
        <Icon className="size-4" />
      </div>
      <div className="min-w-0 flex-1">
        <div className="text-sm font-medium">{title}</div>
        <div className="mt-0.5 text-[13px] leading-relaxed text-muted-foreground">{text}</div>
      </div>
      {children ? <div className="pt-1">{children}</div> : null}
    </div>
  );
}

function StepTitle({ title, text }: { title: string; text: string }) {
  return (
    <div>
      <h2 className="text-base font-semibold">{title}</h2>
      <p className="mt-1 text-[13px] leading-relaxed text-muted-foreground">{text}</p>
    </div>
  );
}

/** First-run wizard (PLAN section 9). Country first and required, then payouts, AI images, AI provider. */
export function SetupPage({ onDone }: { onDone?: () => void }) {
  const { state, save } = useSetup();
  const [step, setStep] = useState(0);
  const [country, setCountry] = useState<Country | null>(state?.country ?? null);
  const [payout, setPayout] = useState<PayoutMethods>(state?.payout ?? DEFAULT_PAYOUT);
  const [aiImages, setAiImages] = useState(state?.aiImages ?? DEFAULT_AI_IMAGES);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Pakistan is the only country Rozi is used in (owner decision 2026-12-03), so the button always suggests it,
  // whatever the Windows region says. Shown as a button only; the owner must still pick.
  const suggestion: Country = 'PK';

  const canNext = step !== 0 || country !== null;
  const last = step === STEPS.length - 1;
  const noPayout = !payout.localBank && !payout.mobileWallet && !payout.payoneer;

  const togglePayoneer = async (on: boolean) => {
    if (on) {
      const ok = await confirm(PAYONEER_CONFIRM);
      if (!ok) return;
    }
    setPayout((p) => ({ ...p, payoneer: on }));
  };

  const finish = async () => {
    if (!country) {
      setStep(0);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await save({ country, payout, aiImages });
      onDone?.();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="mx-auto flex w-full max-w-2xl flex-col py-10">
      <div className="mb-8">
        <h1 className="text-[22px] font-semibold tracking-tight">Set up Rozi</h1>
        <p className="mt-1 text-sm text-muted-foreground">Five short steps. You can change these choices later in Settings.</p>
      </div>

      <ol className="mb-6 flex items-center gap-2" aria-label="Steps">
        {STEPS.map((s, i) => (
          <li key={s} className="flex flex-1 items-center gap-2" aria-current={i === step ? 'step' : undefined}>
            <span
              className={cn(
                'flex size-6 shrink-0 items-center justify-center rounded-full border text-[12px] font-semibold',
                i < step && 'border-primary bg-primary text-primary-foreground',
                i === step && 'border-primary text-primary',
                i > step && 'text-muted-foreground',
              )}
            >
              {i < step ? <Check className="size-3.5" /> : i + 1}
            </span>
            <span className={cn('truncate text-[13px]', i === step ? 'font-medium' : 'text-muted-foreground')}>{s}</span>
            {i < STEPS.length - 1 ? <span className="h-px flex-1 bg-border" /> : null}
          </li>
        ))}
      </ol>

      <Card>
        <CardContent className="space-y-4 p-6">
          {step === 0 ? (
            <>
              <StepTitle title="Which country do you live in?" text="Rozi shows only the earning ways that can pay you in your country. This step is required." />
              <Combobox
                ariaLabel="Country"
                value={nameOf(country)}
                onChange={(n) => setCountry(codeOf(n))}
                options={COUNTRY_NAMES}
                placeholder="Choose your country"
                searchPlaceholder="Type a country name"
                emptyText="No country with that name."
                allowCustom={false}
                mono={false}
              />
              {suggestion && !country ? (
                <Button variant="outline" size="sm" onClick={() => setCountry(suggestion)}>
                  <Globe /> Use {nameOf(suggestion)}
                </Button>
              ) : null}
            </>
          ) : null}

          {step === 1 ? (
            <>
              <StepTitle title="How can you get paid?" text="An earning way shows only if one of these methods can receive its payouts." />
              <Row icon={Landmark} title="Local bank account" text="Bank transfers, and Raast where your bank supports it.">
                <Switch ariaLabel="Local bank account" checked={payout.localBank} onChange={(v) => setPayout((p) => ({ ...p, localBank: v }))} />
              </Row>
              <Row icon={Smartphone} title="Mobile wallet" text="For example JazzCash or Easypaisa. Check the limits in your wallet app.">
                <Switch ariaLabel="Mobile wallet" checked={payout.mobileWallet} onChange={(v) => setPayout((p) => ({ ...p, mobileWallet: v }))} />
              </Row>
              <Row icon={Wallet} title="Payoneer" text="Off by default. It adds ways such as Fiverr and Etsy, but it can charge a yearly low-activity fee.">
                <Switch ariaLabel="Payoneer" checked={payout.payoneer} onChange={(v) => void togglePayoneer(v)} />
              </Row>
              {noPayout ? <p className="text-[13px] text-warning">With no payout method on, Rozi cannot show any earning way.</p> : null}
            </>
          ) : null}

          {step === 2 ? (
            <>
              <StepTitle
                title="AI image generation"
                text="Off by default. Images from a cloud AI cost money. When this is off, posts and flyers use templates, text, and icons."
              />
              <Row icon={ImageOff} title="Make images with AI" text="Turn this on only if your AI provider can make images and you accept the cost.">
                <Switch ariaLabel="Make images with AI" checked={aiImages} onChange={setAiImages} />
              </Row>
            </>
          ) : null}

          {step === 3 ? (
            <>
              <StepTitle
                title="AI provider"
                text="Rozi needs an AI service to work for you. After setup, open AI Providers in the side bar and add one."
              />
              <Row icon={Sparkles} title="Add an AI provider after setup" text="The AI Providers page lists paid, free and local options, such as your Claude subscription or Ollama." />
            </>
          ) : null}

          {step === 4 ? (
            <>
              <StepTitle title="Check this PC" text="Rozi checks what it needs on this PC. A problem here does not stop setup: fix it later, then select Check again in Settings." />
              <PcChecks />
            </>
          ) : null}

          {error ? <p className="text-[13px] text-danger">{error}</p> : null}
        </CardContent>
      </Card>

      <div className="mt-6 flex items-center justify-between">
        <Button variant="ghost" onClick={() => setStep((s) => s - 1)} disabled={step === 0 || saving}>
          <ArrowLeft /> Back
        </Button>
        {last ? (
          <Button onClick={() => void finish()} disabled={!country || saving}>
            <Check /> {saving ? 'Saving…' : 'Finish'}
          </Button>
        ) : (
          <Button onClick={() => setStep((s) => s + 1)} disabled={!canNext}>
            Next <ArrowRight />
          </Button>
        )}
      </div>
    </div>
  );
}
