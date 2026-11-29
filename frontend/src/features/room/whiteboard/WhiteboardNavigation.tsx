import React, { type RefObject } from "react";
import { CompressOutlined, DragOutlined, MinusOutlined, PlusOutlined, RollbackOutlined, UndoOutlined } from "@ant-design/icons";
import { formatWhiteboardZoom, MAX_WHITEBOARD_ZOOM, MIN_MANUAL_WHITEBOARD_ZOOM } from "./whiteboardViewport";
import styles from "./WhiteboardNavigation.module.css";

type WhiteboardNavigationProps = {
  navigationRef: RefObject<HTMLDivElement>;
  zoom: number;
  canFit: boolean;
  panning: boolean;
  onTogglePan?: () => void;
  onStep(direction: 1 | -1): void;
  onReset(): void;
  onReturn(): void;
  onFit(): void;
};

export function WhiteboardNavigation({ navigationRef, zoom, canFit, panning, onTogglePan, onStep, onReset, onReturn, onFit }: WhiteboardNavigationProps) {
  const scale = formatWhiteboardZoom(zoom);
  const touchCommand = `${styles.command} ${styles.touchZoom}`;
  return (
    <div ref={navigationRef} role="group" aria-label="Навигация по доске" className={styles.navigation}
      data-testid="whiteboard-navigation" data-editable={onTogglePan ? "true" : undefined}>
      {onTogglePan && <button type="button" className={touchCommand} aria-pressed={panning}
        aria-label="Перемещение по доске" title="Перемещение по доске" onClick={onTogglePan}>
        <DragOutlined aria-hidden="true" />
      </button>}
      <button type="button" className={touchCommand} aria-label="Уменьшить масштаб" title="Уменьшить масштаб"
        disabled={zoom <= MIN_MANUAL_WHITEBOARD_ZOOM} onClick={() => onStep(-1)}>
        <MinusOutlined aria-hidden="true" />
      </button>
      <button type="button" className={`${styles.command} ${styles.scale}`} aria-label="Сбросить масштаб к 100%"
        aria-description={`Текущий масштаб ${scale}`} title="Сбросить масштаб к 100%" onClick={onReset}>
        <span data-testid="whiteboard-zoom-value" className={`${styles.touchZoom} ${styles.readout}`} aria-hidden="true" hidden={zoom === 1}>{scale}</span>
        <span className={styles.resetLabel}><UndoOutlined aria-hidden="true" />100%</span>
      </button>
      <button type="button" className={touchCommand} aria-label="Увеличить масштаб" title="Увеличить масштаб"
        disabled={zoom >= MAX_WHITEBOARD_ZOOM} onClick={() => onStep(1)}>
        <PlusOutlined aria-hidden="true" />
      </button>
      <button type="button" className={styles.command} aria-label="Вернуться к содержимому" title="Вернуться к содержимому"
        disabled={!canFit} onClick={onReturn}>
        <RollbackOutlined aria-hidden="true" />
        <span className={styles.returnLabel}>К содержимому</span>
      </button>
      <button type="button" className={styles.command} aria-label="Вписать доску" title="Вписать доску"
        disabled={!canFit} onClick={onFit}>
        <CompressOutlined aria-hidden="true" />
        <span className={styles.fitLabel}>Вписать</span>
      </button>
    </div>
  );
}
