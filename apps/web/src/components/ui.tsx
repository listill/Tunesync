import {
  Children,
  Fragment,
  isValidElement,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type ChangeEvent,
  type ComponentType,
  type InputHTMLAttributes,
  type ReactElement,
  type ReactNode,
  type TextareaHTMLAttributes,
} from 'react';
import { createPortal } from 'react-dom';
import {
  AlertCircle,
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  Info,
  Loader2,
  X,
} from 'lucide-react';
import { useI18n } from '../lib/i18n';

export function cn(...classes: Array<string | false | null | undefined>): string {
  return classes.filter(Boolean).join(' ');
}

/* ==========================================================================
   Page Header
   ========================================================================== */

export interface PageHeaderProps {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  className?: string;
}

export function PageHeader({ title, description, actions, className }: PageHeaderProps) {
  return (
    <div
      className={cn(
        'flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between',
        className,
      )}
    >
      <div className="min-w-0 space-y-1">
        <h1 className="text-xl font-semibold tracking-tight text-slate-900 dark:text-zinc-100">
          {title}
        </h1>
        {description && (
          <p className="text-xs leading-relaxed text-slate-500 dark:text-zinc-400 max-w-2xl">
            {description}
          </p>
        )}
      </div>
      {actions && <div className="flex items-center gap-2 shrink-0 flex-wrap">{actions}</div>}
    </div>
  );
}

/* ==========================================================================
   Page Navigation Tabs (dedicated row below PageHeader)
   ========================================================================== */

export interface PageTabOption<T extends string> {
  value: T;
  label: ReactNode;
  icon?: ComponentType<{ className?: string }>;
  badge?: ReactNode;
}

export interface PageTabsProps<T extends string> {
  options: Array<PageTabOption<T>>;
  value: T;
  onChange: (value: T) => void;
  ariaLabel?: string;
  right?: ReactNode;
  className?: string;
}

export function PageTabs<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
  right,
  className,
}: PageTabsProps<T>) {
  return (
    <div className={cn('flex items-center justify-between gap-3 flex-wrap', className)}>
      <div
        role="tablist"
        aria-label={ariaLabel}
        className="inline-flex flex-wrap items-center gap-1 p-1 rounded-xl bg-slate-100/90 dark:bg-zinc-900 border border-slate-200/80 dark:border-zinc-800 max-w-full"
      >
        {options.map((opt) => {
          const Icon = opt.icon;
          const active = opt.value === value;
          return (
            <button
              key={opt.value}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => onChange(opt.value)}
              className={cn(
                'inline-flex items-center justify-center gap-1.5 px-3.5 py-1.5 rounded-lg text-[13px] font-medium transition-colors cursor-pointer whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40',
                active
                  ? 'bg-white dark:bg-zinc-800 text-slate-900 dark:text-zinc-100 shadow-xs ring-1 ring-slate-200/80 dark:ring-zinc-700'
                  : 'text-slate-600 dark:text-zinc-400 hover:text-slate-900 dark:hover:text-zinc-200 hover:bg-white/60 dark:hover:bg-zinc-800/50',
              )}
            >
              {Icon && (
                <Icon
                  className={cn(
                    'size-3.5 shrink-0',
                    active
                      ? 'text-blue-600 dark:text-blue-400'
                      : 'text-slate-400 dark:text-zinc-500',
                  )}
                />
              )}
              <span>{opt.label}</span>
              {opt.badge}
            </button>
          );
        })}
      </div>
      {right && <div className="flex items-center gap-2 flex-wrap shrink-0">{right}</div>}
    </div>
  );
}

/* ==========================================================================
   Card Primitives
   ========================================================================== */

export interface CardProps {
  children: ReactNode;
  className?: string;
  padded?: boolean;
  divided?: boolean;
}

export function Card({ children, className, padded = false, divided = false }: CardProps) {
  return (
    <div
      className={cn(
        'bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 rounded-xl shadow-xs',
        padded && 'p-4 sm:p-5',
        divided && 'divide-y divide-slate-200 dark:divide-zinc-800',
        className,
      )}
    >
      {children}
    </div>
  );
}

export interface CardHeaderProps {
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  icon?: ReactNode;
  noBorder?: boolean;
  className?: string;
}

export function CardHeader({
  title,
  description,
  action,
  icon,
  noBorder = false,
  className,
}: CardHeaderProps) {
  return (
    <div
      className={cn(
        'px-4 py-3.5 sm:px-5 flex items-center justify-between gap-3',
        !noBorder && 'border-b border-slate-200 dark:border-zinc-800',
        className,
      )}
    >
      <div className="flex items-center gap-3 min-w-0">
        {icon && (
          <div className="size-8 rounded-lg bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300 grid place-items-center shrink-0">
            {icon}
          </div>
        )}
        <div className="min-w-0 space-y-0.5">
          <h2 className="text-sm font-semibold text-slate-900 dark:text-zinc-100 truncate">
            {title}
          </h2>
          {description && (
            <p className="text-xs text-slate-500 dark:text-zinc-400 leading-relaxed max-w-2xl">
              {description}
            </p>
          )}
        </div>
      </div>
      {action && <div className="flex items-center gap-2 shrink-0">{action}</div>}
    </div>
  );
}

export function CardBody({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return <div className={cn('p-4 sm:p-5', className)}>{children}</div>;
}

export function CardFooter({
  children,
  noBorder = false,
  className,
}: {
  children: ReactNode;
  noBorder?: boolean;
  className?: string;
}) {
  return (
    <div
      className={cn(
        'px-4 py-3 sm:px-5 flex items-center justify-end gap-2',
        !noBorder && 'border-t border-slate-200 dark:border-zinc-800',
        className,
      )}
    >
      {children}
    </div>
  );
}

/* ==========================================================================
   KPI Stat Card
   ========================================================================== */

export interface StatCardProps {
  label: string;
  value: ReactNode;
  meta?: ReactNode;
  icon?: ReactNode;
  onClick?: () => void;
  className?: string;
}

export function StatCard({ label, value, meta, icon, onClick, className }: StatCardProps) {
  const inner = (
    <>
      <div className="min-w-0 space-y-1">
        <div className="text-xs font-medium text-slate-500 dark:text-zinc-400 truncate">
          {label}
        </div>
        <div className="text-2xl font-semibold tracking-tight text-slate-900 dark:text-zinc-100 tabular-nums">
          {value}
        </div>
        {meta && (
          <div className="text-xs font-mono text-slate-500 dark:text-zinc-400 truncate">{meta}</div>
        )}
      </div>
      {icon && (
        <div className="size-9 rounded-lg bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300 grid place-items-center shrink-0">
          {icon}
        </div>
      )}
    </>
  );

  const baseClass =
    'bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 rounded-xl shadow-xs p-4 sm:p-5 flex items-start justify-between gap-3 w-full text-left';

  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        className={cn(
          baseClass,
          'cursor-pointer hover:border-slate-300 dark:hover:border-zinc-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40',
          className,
        )}
      >
        {inner}
      </button>
    );
  }

  return <div className={cn(baseClass, className)}>{inner}</div>;
}

/* ==========================================================================
   Button
   ========================================================================== */

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'danger-soft';
export type ButtonSize = 'xs' | 'sm' | 'md' | 'lg';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  iconOnly?: boolean;
  loading?: boolean;
}

const BUTTON_VARIANT_CLASSES: Record<ButtonVariant, string> = {
  primary:
    'bg-blue-600 text-white hover:bg-blue-700 active:bg-blue-800 dark:bg-blue-500 dark:hover:bg-blue-400 dark:active:bg-blue-600 shadow-xs',
  secondary:
    'bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-700 text-slate-800 dark:text-zinc-100 hover:bg-slate-50 dark:hover:bg-zinc-800 hover:border-slate-300 dark:hover:border-zinc-600 shadow-xs',
  ghost:
    'bg-transparent text-slate-600 dark:text-zinc-400 hover:text-slate-900 dark:hover:text-zinc-100 hover:bg-slate-100 dark:hover:bg-zinc-800',
  danger:
    'bg-rose-600 text-white hover:bg-rose-700 active:bg-rose-800 dark:bg-rose-600 dark:hover:bg-rose-500 shadow-xs',
  'danger-soft':
    'bg-rose-50 dark:bg-rose-950/50 text-rose-600 dark:text-rose-400 border border-rose-200/70 dark:border-rose-900/60 hover:bg-rose-100 dark:hover:bg-rose-950',
};

const BUTTON_SIZE_CLASSES: Record<ButtonSize, string> = {
  xs: 'h-7 px-2 text-[11.5px] gap-1 rounded-md',
  sm: 'h-8 px-2.5 text-xs gap-1.5 rounded-lg',
  md: 'h-[34px] px-3 text-[13px] gap-1.5 rounded-lg',
  lg: 'h-[38px] px-4 text-sm gap-2 rounded-lg',
};

const BUTTON_ICON_ONLY_CLASSES: Record<ButtonSize, string> = {
  xs: 'size-7 p-0 rounded-md',
  sm: 'size-8 p-0 rounded-lg',
  md: 'size-[34px] p-0 rounded-lg',
  lg: 'size-[38px] p-0 rounded-lg',
};

export function Button({
  variant = 'secondary',
  size = 'md',
  iconOnly = false,
  loading = false,
  disabled,
  type = 'button',
  className,
  children,
  ...rest
}: ButtonProps) {
  const isDisabled = disabled || loading;

  return (
    <button
      type={type}
      disabled={isDisabled}
      aria-busy={loading || undefined}
      className={cn(
        'inline-flex items-center justify-center font-medium whitespace-nowrap shrink-0',
        'transition-transform duration-100 ease-out active:scale-[0.98] disabled:active:scale-100',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40',
        'disabled:opacity-50 disabled:cursor-not-allowed',
        BUTTON_VARIANT_CLASSES[variant],
        iconOnly ? BUTTON_ICON_ONLY_CLASSES[size] : BUTTON_SIZE_CLASSES[size],
        className,
      )}
      {...rest}
    >
      {loading && <Loader2 className="size-3.5 animate-spin shrink-0" aria-hidden="true" />}
      {children}
    </button>
  );
}

/* ==========================================================================
   Form Controls (Input, Textarea, Select, FormField)
   ========================================================================== */

export type ControlSize = 'sm' | 'md' | 'lg';

const CONTROL_BASE =
  'w-full bg-white dark:bg-zinc-950 border border-slate-200 dark:border-zinc-700 hover:border-slate-300 dark:hover:border-zinc-600 focus-visible:border-blue-500 dark:focus-visible:border-blue-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/20 rounded-lg text-slate-900 dark:text-zinc-100 placeholder:text-slate-400 dark:placeholder:text-zinc-500 disabled:opacity-50 disabled:cursor-not-allowed';

const CONTROL_SIZE_CLASSES: Record<ControlSize, string> = {
  sm: 'h-8 px-2.5 text-xs',
  md: 'h-[34px] px-3 text-[13px]',
  lg: 'h-[38px] px-3.5 text-sm',
};

export interface InputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'size'> {
  size?: ControlSize;
  mono?: boolean;
}

export function Input({ size = 'md', mono = false, className, ...rest }: InputProps) {
  return (
    <input
      className={cn(CONTROL_BASE, CONTROL_SIZE_CLASSES[size], mono && 'font-mono', className)}
      {...rest}
    />
  );
}

export interface TextareaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  mono?: boolean;
}

export function Textarea({ mono = false, className, ...rest }: TextareaProps) {
  return (
    <textarea
      className={cn(
        CONTROL_BASE,
        'px-3 py-2 text-[13px] min-h-20 resize-y leading-relaxed',
        mono && 'font-mono text-xs',
        className,
      )}
      {...rest}
    />
  );
}

export interface SelectOption {
  value: string;
  label: string;
  icon?: ReactNode;
  badge?: string;
  disabled?: boolean;
}

export interface SelectProps {
  id?: string;
  name?: string;
  value?: string;
  defaultValue?: string;
  placeholder?: string;
  size?: ControlSize;
  mono?: boolean;
  disabled?: boolean;
  required?: boolean;
  className?: string;
  options?: SelectOption[];
  children?: ReactNode;
  onValueChange?: (value: string) => void;
  onChange?: (e: ChangeEvent<HTMLSelectElement>) => void;
}

function extractText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) return extractText(node.props.children);
  return '';
}

function parseOptionChildren(children: ReactNode): SelectOption[] {
  const result: SelectOption[] = [];
  Children.forEach(children, (child) => {
    if (!isValidElement(child)) return;
    if (child.type === Fragment) {
      result.push(
        ...parseOptionChildren((child as ReactElement<{ children?: ReactNode }>).props.children),
      );
      return;
    }
    if (child.type === 'option') {
      const props = (
        child as ReactElement<{ value?: string | number; disabled?: boolean; children?: ReactNode }>
      ).props;
      const label = extractText(props.children).trim();
      const value = props.value !== undefined ? String(props.value) : label;
      result.push({ value, label, disabled: Boolean(props.disabled) });
    }
  });
  return result;
}

export function Select({
  id,
  name,
  value,
  defaultValue,
  placeholder,
  size = 'md',
  mono = false,
  disabled = false,
  required = false,
  className,
  options,
  children,
  onValueChange,
  onChange,
}: SelectProps) {
  const { t } = useI18n();
  const parsedOptions = useMemo(
    () => (options ? options : parseOptionChildren(children)),
    [options, children],
  );

  const [internalValue, setInternalValue] = useState<string>(defaultValue ?? '');
  const currentValue = value !== undefined ? String(value) : internalValue;
  const [open, setOpen] = useState(false);
  const [highlightedIndex, setHighlightedIndex] = useState(-1);
  const [menuPos, setMenuPos] = useState<{
    top: number;
    left: number;
    width: number;
    openUpward: boolean;
  } | null>(null);

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const selectedOption = parsedOptions.find((o) => o.value === currentValue);
  const displayLabel = selectedOption?.label ?? placeholder ?? t('ui.select');
  const isPlaceholder = !selectedOption || selectedOption.value === '';

  const updatePosition = () => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const estimatedMenuHeight = Math.min(264, parsedOptions.length * 36 + 12);
    const spaceBelow = window.innerHeight - rect.bottom;
    const openUpward = spaceBelow < estimatedMenuHeight && rect.top > spaceBelow;
    const maxViewportWidth = Math.max(160, Math.min(360, window.innerWidth - 16));
    const minMenuWidth = Math.min(Math.max(rect.width, 216), maxViewportWidth);
    const clampedLeft = Math.max(8, Math.min(rect.left, window.innerWidth - minMenuWidth - 8));
    setMenuPos({
      top: openUpward ? rect.top - 6 : rect.bottom + 6,
      left: clampedLeft,
      width: minMenuWidth,
      openUpward,
    });
  };

  useEffect(() => {
    if (!open) return;
    updatePosition();

    const activeIdx = parsedOptions.findIndex((o) => o.value === currentValue && !o.disabled);
    setHighlightedIndex(activeIdx >= 0 ? activeIdx : 0);

    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onResizeOrScroll = () => updatePosition();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' || e.key === 'Tab') {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };

    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('resize', onResizeOrScroll);
    window.addEventListener('scroll', onResizeOrScroll, true);
    window.addEventListener('keydown', onKeyDown);

    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('resize', onResizeOrScroll);
      window.removeEventListener('scroll', onResizeOrScroll, true);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open, currentValue, parsedOptions]);

  const commitValue = (nextValue: string) => {
    if (value === undefined) {
      setInternalValue(nextValue);
    }
    onValueChange?.(nextValue);
    if (onChange) {
      const syntheticEvent = {
        target: { value: nextValue, name: name ?? '' },
        currentTarget: { value: nextValue, name: name ?? '' },
      } as unknown as ChangeEvent<HTMLSelectElement>;
      onChange(syntheticEvent);
    }
    setOpen(false);
    triggerRef.current?.focus();
  };

  const handleTriggerKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    if (!open) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        setOpen(true);
      }
      return;
    }

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setHighlightedIndex((prev) => {
        for (let step = 1; step <= parsedOptions.length; step++) {
          const next = (prev + step) % parsedOptions.length;
          if (!parsedOptions[next]?.disabled) return next;
        }
        return prev;
      });
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setHighlightedIndex((prev) => {
        for (let step = 1; step <= parsedOptions.length; step++) {
          const next = (prev - step + parsedOptions.length) % parsedOptions.length;
          if (!parsedOptions[next]?.disabled) return next;
        }
        return prev;
      });
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      const opt = parsedOptions[highlightedIndex];
      if (opt && !opt.disabled) {
        commitValue(opt.value);
      }
    }
  };

  return (
    <div className="relative w-full">
      {required && (
        <input
          type="text"
          tabIndex={-1}
          aria-hidden="true"
          required
          value={currentValue}
          onChange={() => {}}
          className="sr-only"
        />
      )}

      <button
        ref={triggerRef}
        id={id}
        type="button"
        role="combobox"
        aria-expanded={open}
        aria-haspopup="listbox"
        disabled={disabled}
        onClick={() => !disabled && setOpen((v) => !v)}
        onKeyDown={handleTriggerKeyDown}
        className={cn(
          CONTROL_BASE,
          CONTROL_SIZE_CLASSES[size],
          'flex items-center justify-between gap-2 text-left cursor-pointer',
          open && 'border-blue-500 dark:border-blue-400 ring-2 ring-blue-500/20',
          mono && 'font-mono',
          className,
        )}
      >
        <span className="flex items-center gap-2 min-w-0 flex-1">
          {selectedOption?.icon && (
            <span className="shrink-0 flex items-center" aria-hidden="true">
              {selectedOption.icon}
            </span>
          )}
          <span
            className={cn(
              'truncate',
              isPlaceholder
                ? 'text-slate-400 dark:text-zinc-500'
                : 'text-slate-900 dark:text-zinc-100',
            )}
          >
            {displayLabel}
          </span>
          {selectedOption?.badge && (
            <span className="text-[10.5px] font-mono uppercase px-1.5 py-0.5 rounded bg-slate-100 dark:bg-zinc-800 text-slate-500 dark:text-zinc-400 shrink-0 leading-none">
              {selectedOption.badge}
            </span>
          )}
        </span>
        <ChevronDown
          className={cn(
            'size-3.5 text-slate-400 dark:text-zinc-500 shrink-0 transition-transform duration-150 ease-out',
            open && 'rotate-180 text-slate-700 dark:text-zinc-200',
          )}
          aria-hidden="true"
        />
      </button>

      {open &&
        menuPos &&
        createPortal(
          <div
            ref={menuRef}
            role="listbox"
            style={{
              position: 'fixed',
              left: `${menuPos.left}px`,
              minWidth: `${menuPos.width}px`,
              maxWidth: `${Math.max(216, Math.min(360, window.innerWidth - 16))}px`,
              width: 'max-content',
              top: menuPos.openUpward ? undefined : `${menuPos.top}px`,
              bottom: menuPos.openUpward ? `${window.innerHeight - menuPos.top}px` : undefined,
            }}
            className={cn(
              'z-[100] rounded-xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-700 shadow-lg p-1 max-h-64 overflow-y-auto',
              menuPos.openUpward ? 'animate-ts-popover-up' : 'animate-ts-popover-down',
            )}
          >
            {parsedOptions.length === 0 ? (
              <div className="px-2.5 py-2 text-xs text-slate-400 dark:text-zinc-500 text-center">
                {t('ui.noOptions')}
              </div>
            ) : (
              parsedOptions.map((opt, idx) => {
                const selected = opt.value === currentValue;
                const highlighted = idx === highlightedIndex;
                return (
                  <button
                    key={`${opt.value}-${idx}`}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    disabled={opt.disabled}
                    onMouseEnter={() => setHighlightedIndex(idx)}
                    onClick={() => !opt.disabled && commitValue(opt.value)}
                    className={cn(
                      'w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg text-[13px] text-left cursor-pointer',
                      mono && 'font-mono text-xs',
                      opt.disabled && 'opacity-45 cursor-not-allowed',
                      highlighted &&
                        !opt.disabled &&
                        'bg-slate-100 dark:bg-zinc-800 text-slate-900 dark:text-zinc-100',
                      !highlighted &&
                        (selected
                          ? 'text-slate-900 dark:text-zinc-100'
                          : 'text-slate-700 dark:text-zinc-300'),
                      selected && 'font-medium',
                    )}
                  >
                    <span className="flex items-center gap-2 min-w-0 flex-1">
                      {opt.icon && (
                        <span className="shrink-0 flex items-center" aria-hidden="true">
                          {opt.icon}
                        </span>
                      )}
                      <span className="truncate">{opt.label}</span>
                      {opt.badge && (
                        <span className="text-[10.5px] font-mono uppercase px-1.5 py-0.5 rounded bg-slate-100 dark:bg-zinc-800 text-slate-500 dark:text-zinc-400 shrink-0 leading-none">
                          {opt.badge}
                        </span>
                      )}
                    </span>
                    {selected && (
                      <Check
                        className="size-3.5 text-blue-600 dark:text-blue-400 shrink-0"
                        aria-hidden="true"
                      />
                    )}
                  </button>
                );
              })
            )}
          </div>,
          document.body,
        )}
    </div>
  );
}

export interface FormFieldProps {
  label: ReactNode;
  htmlFor?: string;
  help?: ReactNode;
  error?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
}

export function FormField({
  label,
  htmlFor,
  help,
  error,
  action,
  children,
  className,
}: FormFieldProps) {
  return (
    <div className={cn('space-y-1.5', className)}>
      <div className="flex items-center justify-between gap-2 min-h-6">
        <label
          htmlFor={htmlFor}
          className="block text-xs font-medium text-slate-700 dark:text-zinc-300"
        >
          {label}
        </label>
        {action && <div className="shrink-0">{action}</div>}
      </div>
      {children}
      {error ? (
        <p className="text-xs text-rose-600 dark:text-rose-400">{error}</p>
      ) : (
        help && (
          <p className="text-xs leading-relaxed text-slate-500 dark:text-zinc-400 max-w-2xl">
            {help}
          </p>
        )
      )}
    </div>
  );
}

/* ==========================================================================
   Switch
   ========================================================================== */

export interface SwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label?: ReactNode;
  labelPosition?: 'left' | 'right';
  ariaLabel?: string;
  disabled?: boolean;
  size?: 'sm' | 'md';
  className?: string;
}

export function Switch({
  checked,
  onChange,
  label,
  labelPosition = 'left',
  ariaLabel,
  disabled = false,
  size = 'sm',
  className,
}: SwitchProps) {
  const trackSize = size === 'md' ? 'h-6 w-11' : 'h-5 w-9';
  const thumbSize = size === 'md' ? 'size-4' : 'size-3.5';
  const thumbTranslate =
    size === 'md'
      ? checked
        ? 'translate-x-[24px]'
        : 'translate-x-[4px]'
      : checked
        ? 'translate-x-[18px]'
        : 'translate-x-[3px]';

  const track = (
    <span
      aria-hidden="true"
      className={cn(
        'relative inline-flex shrink-0 items-center rounded-full',
        trackSize,
        checked
          ? 'bg-blue-600 dark:bg-blue-500 group-hover:bg-blue-700 dark:group-hover:bg-blue-400'
          : 'bg-slate-300 dark:bg-zinc-700 group-hover:bg-slate-400 dark:group-hover:bg-zinc-600',
      )}
    >
      <span
        className={cn(
          'inline-block rounded-full bg-white shadow-xs transition-transform duration-180 ease-out',
          thumbSize,
          thumbTranslate,
        )}
      />
    </span>
  );

  const labelEl =
    label !== undefined ? (
      <span
        className={cn(
          'text-xs font-medium whitespace-nowrap select-none',
          checked
            ? 'text-slate-900 dark:text-zinc-100'
            : 'text-slate-500 dark:text-zinc-400',
        )}
      >
        {label}
      </span>
    ) : null;

  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        'group inline-flex items-center gap-2 rounded-full cursor-pointer shrink-0',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40 focus-visible:ring-offset-2 focus-visible:ring-offset-white dark:focus-visible:ring-offset-zinc-900',
        'disabled:opacity-50 disabled:cursor-not-allowed',
        className,
      )}
    >
      {labelPosition === 'left' && labelEl}
      {track}
      {labelPosition === 'right' && labelEl}
    </button>
  );
}

/* ==========================================================================
   StatusDot, Pill & SegmentedControl
   ========================================================================== */

export type SemanticTone = 'success' | 'warning' | 'error' | 'info' | 'neutral';

const DOT_TONE_CLASSES: Record<SemanticTone, string> = {
  success: 'bg-emerald-500',
  warning: 'bg-amber-500',
  error: 'bg-rose-500',
  info: 'bg-blue-500',
  neutral: 'bg-slate-400 dark:bg-zinc-500',
};

export interface StatusDotProps {
  tone?: SemanticTone;
  label?: ReactNode;
  pulse?: boolean;
  className?: string;
}

export function StatusDot({
  tone = 'neutral',
  label,
  pulse = false,
  className,
}: StatusDotProps) {
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 text-xs text-slate-700 dark:text-zinc-300 whitespace-nowrap',
        className,
      )}
    >
      <span
        className={cn(
          'size-2 rounded-full shrink-0',
          DOT_TONE_CLASSES[tone],
          pulse && 'animate-pulse',
        )}
        aria-hidden="true"
      />
      {label !== undefined && <span>{label}</span>}
    </span>
  );
}

const PILL_TONE_CLASSES: Record<SemanticTone, string> = {
  neutral: 'bg-slate-100 text-slate-600 dark:bg-zinc-800 dark:text-zinc-300',
  success: 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400',
  warning: 'bg-amber-50 text-amber-700 dark:bg-amber-950/60 dark:text-amber-400',
  error: 'bg-rose-50 text-rose-700 dark:bg-rose-950/60 dark:text-rose-400',
  info: 'bg-blue-50 text-blue-700 dark:bg-blue-950/60 dark:text-blue-300',
};

export interface PillProps {
  tone?: SemanticTone;
  mono?: boolean;
  children: ReactNode;
  className?: string;
}

export function Pill({ tone = 'neutral', mono = false, children, className }: PillProps) {
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11.5px] font-medium whitespace-nowrap shrink-0',
        PILL_TONE_CLASSES[tone],
        mono && 'font-mono',
        className,
      )}
    >
      {children}
    </span>
  );
}

export interface SegmentedOption<T extends string> {
  value: T;
  label: ReactNode;
}

export interface SegmentedControlProps<T extends string> {
  options: Array<SegmentedOption<T>>;
  value: T;
  onChange: (value: T) => void;
  className?: string;
}

export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  className,
}: SegmentedControlProps<T>) {
  return (
    <div
      role="tablist"
      className={cn(
        'inline-flex items-center gap-0.5 h-8 p-0.5 rounded-full bg-slate-200/70 dark:bg-zinc-800',
        className,
      )}
    >
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(opt.value)}
            className={cn(
              'inline-flex items-center justify-center h-7 px-2.5 text-xs font-medium leading-none rounded-full whitespace-nowrap transition-transform duration-100 active:scale-[0.98]',
              active
                ? 'bg-white dark:bg-zinc-900 text-slate-900 dark:text-zinc-100 shadow-xs'
                : 'text-slate-600 dark:text-zinc-400 hover:text-slate-900 dark:hover:text-zinc-100',
            )}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

/* ==========================================================================
   Alert Banner
   ========================================================================== */

export type AlertTone = 'info' | 'success' | 'warning' | 'error';

export interface AlertBannerProps {
  tone?: AlertTone;
  title?: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  footer?: ReactNode;
  icon?: ReactNode;
  className?: string;
  children?: ReactNode;
}

const ALERT_STYLES: Record<
  AlertTone,
  { wrap: string; icon: string; divider: string }
> = {
  info: {
    wrap: 'bg-blue-50/70 dark:bg-blue-950/30 border border-blue-200/80 dark:border-blue-900/60',
    icon: 'text-blue-600 dark:text-blue-400',
    divider: 'border-t border-blue-200/70 dark:border-blue-900/50',
  },
  success: {
    wrap: 'bg-emerald-50/70 dark:bg-emerald-950/30 border border-emerald-200/80 dark:border-emerald-900/60',
    icon: 'text-emerald-600 dark:text-emerald-400',
    divider: 'border-t border-emerald-200/70 dark:border-emerald-900/50',
  },
  warning: {
    wrap: 'bg-amber-50/70 dark:bg-amber-950/30 border border-amber-200/80 dark:border-amber-900/60',
    icon: 'text-amber-600 dark:text-amber-400',
    divider: 'border-t border-amber-200/70 dark:border-amber-900/50',
  },
  error: {
    wrap: 'bg-rose-50/70 dark:bg-rose-950/30 border border-rose-200/80 dark:border-rose-900/60',
    icon: 'text-rose-600 dark:text-rose-400',
    divider: 'border-t border-rose-200/70 dark:border-rose-900/50',
  },
};

const DEFAULT_ALERT_ICONS: Record<AlertTone, typeof Info> = {
  info: Info,
  success: CheckCircle2,
  warning: AlertTriangle,
  error: AlertCircle,
};

export function AlertBanner({
  tone = 'info',
  title,
  description,
  action,
  footer,
  icon,
  className,
  children,
}: AlertBannerProps) {
  const DefaultIcon = DEFAULT_ALERT_ICONS[tone];
  const styles = ALERT_STYLES[tone];

  return (
    <div
      role={tone === 'error' || tone === 'warning' ? 'alert' : 'status'}
      className={cn(styles.wrap, 'rounded-xl overflow-hidden', className)}
    >
      <div className="px-4 py-3.5 sm:px-5 flex items-center justify-between gap-4">
        <div className="flex items-center gap-3 min-w-0">
          <span className={cn('hidden sm:inline-flex shrink-0', styles.icon)} aria-hidden="true">
            {icon ?? <DefaultIcon className="size-5" />}
          </span>
          <div className="min-w-0 space-y-0.5">
            {title && (
              <div className="text-sm font-medium text-slate-900 dark:text-zinc-100">{title}</div>
            )}
            {description && (
              <div className="text-xs leading-relaxed text-slate-600 dark:text-zinc-400 max-w-2xl">
                {description}
              </div>
            )}
            {children}
          </div>
        </div>
        {action && <div className="shrink-0">{action}</div>}
      </div>
      {footer && (
        <div className={cn(styles.divider, 'px-4 py-2.5 sm:px-5 text-xs text-slate-600 dark:text-zinc-400')}>
          {footer}
        </div>
      )}
    </div>
  );
}

/* ==========================================================================
   Empty State
   ========================================================================== */

export interface EmptyStateProps {
  icon?: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  compact?: boolean;
  className?: string;
}

export function EmptyState({
  icon,
  title,
  description,
  action,
  compact = false,
  className,
}: EmptyStateProps) {
  return (
    <div
      className={cn(
        'bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 rounded-xl shadow-xs text-center flex flex-col items-center gap-3',
        compact ? 'px-5 py-8' : 'px-6 py-12',
        className,
      )}
    >
      {icon && (
        <div className="size-11 rounded-xl bg-slate-100 dark:bg-zinc-800 text-slate-500 dark:text-zinc-400 grid place-items-center shrink-0">
          {icon}
        </div>
      )}
      <div className="space-y-1 max-w-sm">
        <p className="text-sm font-medium text-slate-900 dark:text-zinc-100">{title}</p>
        {description && (
          <p className="text-xs leading-relaxed text-slate-500 dark:text-zinc-400">{description}</p>
        )}
      </div>
      {action && (
        <div className="pt-1 flex items-center gap-2 flex-wrap justify-center">{action}</div>
      )}
    </div>
  );
}

/* ==========================================================================
   Modal / Dialog
   ========================================================================== */

export type ModalSize = 'sm' | 'md' | 'lg' | 'xl';

export interface ModalProps {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  description?: ReactNode;
  size?: ModalSize;
  footer?: ReactNode;
  children: ReactNode;
  className?: string;
}

const MODAL_SIZE_CLASSES: Record<ModalSize, string> = {
  sm: 'max-w-md',
  md: 'max-w-lg',
  lg: 'max-w-3xl',
  xl: 'max-w-5xl',
};

export function Modal({
  open,
  onClose,
  title,
  description,
  size = 'sm',
  footer,
  children,
  className,
}: ModalProps) {
  const { t } = useI18n();
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open, onClose]);

  if (!open) return null;

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/50 backdrop-blur-[2px] animate-ts-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        className={cn(
          'w-full max-h-[85vh] bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 shadow-2xl rounded-2xl flex flex-col overflow-hidden animate-ts-modal',
          MODAL_SIZE_CLASSES[size],
          className,
        )}
      >
        <div className="px-5 pt-5 pb-3.5 border-b border-slate-200 dark:border-zinc-800 flex items-start justify-between gap-4 shrink-0">
          <div className="min-w-0">
            <h3 className="text-base font-semibold text-slate-900 dark:text-zinc-100">{title}</h3>
            {description && (
              <p className="mt-1 text-[13px] text-slate-500 dark:text-zinc-400 leading-relaxed">
                {description}
              </p>
            )}
          </div>
          <Button
            variant="ghost"
            size="sm"
            iconOnly
            onClick={onClose}
            aria-label={t('ui.closeDialog')}
            title={t('common.close')}
          >
            <X className="size-4" />
          </Button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto px-5 py-4">{children}</div>

        {footer && (
          <div className="px-5 py-3.5 border-t border-slate-200 dark:border-zinc-800 flex items-center justify-end gap-2 shrink-0">
            {footer}
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}

/* ==========================================================================
   Audio Equalizer Indicator (Live Playing Micro-Animation)
   ========================================================================== */

export function AudioEqualizer({
  playing = true,
  className,
}: {
  playing?: boolean;
  className?: string;
}) {
  return (
    <span
      aria-hidden="true"
      className={cn('inline-flex items-end gap-[2px] h-3 w-3 shrink-0', className)}
    >
      <span
        className={cn(
          'w-[2.5px] h-full rounded-full bg-current transition-transform duration-200',
          playing ? 'animate-ts-eq-1' : 'scale-y-[0.35]',
        )}
      />
      <span
        className={cn(
          'w-[2.5px] h-full rounded-full bg-current transition-transform duration-200',
          playing ? 'animate-ts-eq-2' : 'scale-y-[0.55]',
        )}
      />
      <span
        className={cn(
          'w-[2.5px] h-full rounded-full bg-current transition-transform duration-200',
          playing ? 'animate-ts-eq-3' : 'scale-y-[0.4]',
        )}
      />
    </span>
  );
}
