import { useRef, useState } from "react";

export interface CompactSearchInputProps {
  value: string;
  onChange: (value: string) => void;
  ariaLabel?: string;
  placeholder?: string;
  className?: string;
}

/**
 * 紧凑搜索框：默认仅展示「放大镜 + 搜索」的极简宽度，
 * 聚焦或输入关键词时平滑展开，清空并失焦后自动回缩；桌面端与手机端体验统一。
 */
export function CompactSearchInput({
  value,
  onChange,
  ariaLabel = "搜索",
  placeholder = "搜索",
  className = "",
}: CompactSearchInputProps) {
  const [focused, setFocused] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const expanded = focused || value.length > 0;

  return (
    <div
      className={`fz-search inline-flex items-center h-8 px-2.5 gap-1.5 flex-shrink-0 ${
        expanded ? "w-40 sm:w-48" : "w-[76px]"
      } ${className}`}
      onClick={() => inputRef.current?.focus()}
    >
      <svg
        className="w-3.5 h-3.5 text-default-400 flex-shrink-0 pointer-events-none"
        fill="none"
        stroke="currentColor"
        strokeWidth={2}
        viewBox="0 0 24 24"
        aria-hidden="true"
      >
        <circle cx="11" cy="11" r="7" />
        <path d="m20 20-3.5-3.5" strokeLinecap="round" />
      </svg>
      <input
        ref={inputRef}
        type="text"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        placeholder={placeholder}
        aria-label={ariaLabel}
        className="fz-search-input w-full min-w-0 bg-transparent text-[12.5px] leading-none text-foreground placeholder:text-default-400 outline-none"
      />
      {value.length > 0 && (
        <button
          type="button"
          aria-label="清空搜索"
          onMouseDown={(e) => e.preventDefault()}
          onClick={(e) => {
            e.stopPropagation();
            onChange("");
            inputRef.current?.focus();
          }}
          className="text-default-400 hover:text-foreground transition-colors flex-shrink-0 cursor-pointer p-0.5 -mr-0.5"
        >
          <svg
            className="w-3 h-3"
            fill="none"
            stroke="currentColor"
            strokeWidth={2.2}
            viewBox="0 0 24 24"
          >
            <path d="M18 6 6 18M6 6l12 12" strokeLinecap="round" />
          </svg>
        </button>
      )}
    </div>
  );
}
