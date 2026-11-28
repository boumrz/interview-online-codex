import React, { useCallback } from "react";
import { Button } from "antd";
import type { useMarkdownPreview } from "./useMarkdownPreview";

type Props = {
  readonly preview: ReturnType<typeof useMarkdownPreview>;
  readonly className?: string;
  readonly emptyText: string;
  readonly emptyContent?: React.ReactNode;
  readonly visualOnly?: boolean;
};

export function MarkdownPreviewContent({ preview, className, emptyText, emptyContent, visualOnly = false }: Props) {
  const setContent = useCallback((element: HTMLDivElement | null) => {
    if (element) element.inert = visualOnly;
  }, [visualOnly]);

  if (preview.error) return <div role="alert">
    <p>Не удалось подготовить предпросмотр.</p>
    <Button type="link" htmlType="button" onClick={preview.retry}>Повторить предпросмотр</Button>
  </div>;
  if (preview.loading && !preview.html) return null;
  if (!preview.html) return emptyContent ?? (emptyText ? <p>{emptyText}</p> : null);
  return <div
    ref={setContent}
    aria-hidden={visualOnly || undefined}
    className={className}
    dangerouslySetInnerHTML={{ __html: preview.html }}
  />;
}
