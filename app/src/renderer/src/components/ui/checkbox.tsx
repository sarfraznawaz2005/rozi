import { Check } from "lucide-react";
import { Checkbox as CheckboxPrimitive } from "radix-ui";
import type { ReactNode } from "react";
import { cn } from "@renderer/lib/utils";

/** A checkbox with its label. The whole row can be clicked. */
export function Checkbox({
	checked,
	onChange,
	children,
	disabled,
	className,
	...rest
}: {
	checked: boolean;
	onChange: (v: boolean) => void;
	children: ReactNode;
	disabled?: boolean;
	className?: string;
	"data-testid"?: string;
}) {
	return (
		<label className={cn("flex cursor-pointer items-start gap-2.5 leading-snug", disabled && "cursor-default opacity-60", className)} {...rest}>
			<CheckboxPrimitive.Root
				checked={checked}
				onCheckedChange={(v) => onChange(v === true)}
				disabled={disabled}
				className="mt-px grid size-4 shrink-0 place-items-center rounded-[4px] border border-input bg-background transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring data-[state=checked]:border-primary data-[state=checked]:bg-primary data-[state=checked]:text-primary-foreground"
			>
				<CheckboxPrimitive.Indicator>
					<Check className="size-3" strokeWidth={3} />
				</CheckboxPrimitive.Indicator>
			</CheckboxPrimitive.Root>
			<span className={cn(checked && "text-muted-foreground")}>{children}</span>
		</label>
	);
}
