import { beforeAll, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { ZaloDrawingModal, isBlank, type DrawAction } from './ZaloDrawingModal';
import { ZaloFeatureMenu } from './ZaloFeatureMenu';

const stroke: DrawAction = { kind: 'stroke', color: '#000', size: 3, erase: false, points: [{ x: 1, y: 1 }] };

// jsdom has no canvas: drawing calls go to nothing
beforeAll(() => {
  HTMLCanvasElement.prototype.getContext = vi.fn(() => null) as never;
});

describe('isBlank', () => {
  it('is blank with no strokes, or when the last thing was clearing the page', () => {
    expect(isBlank([])).toBe(true);
    expect(isBlank([stroke])).toBe(false);
    expect(isBlank([stroke, { kind: 'clear' }])).toBe(true);
    expect(isBlank([stroke, { kind: 'clear' }, stroke])).toBe(false);
  });
});

describe('ZaloDrawingModal', () => {
  it('cannot add an empty drawing, and a stroke enables it', () => {
    render(<ZaloDrawingModal onClose={vi.fn()} onDone={vi.fn()} />);
    const add = screen.getByRole('button', { name: 'Thêm vào tin nhắn' }) as HTMLButtonElement;
    expect(add.disabled).toBe(true);
    const canvas = screen.getByLabelText('Khung vẽ');
    canvas.setPointerCapture = vi.fn();
    fireEvent.pointerDown(canvas, { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    fireEvent.pointerUp(canvas, { pointerId: 1 });
    expect(add.disabled).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Hoàn tác' }));
    expect(add.disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Làm lại' }));
    expect(add.disabled).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Xoá hết' }));
    expect(add.disabled).toBe(true);
  });

  it('closes on Escape', () => {
    const onClose = vi.fn();
    render(<ZaloDrawingModal onClose={onClose} onDone={vi.fn()} />);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalled();
  });
});

describe('ZaloFeatureMenu', () => {
  it('opens on +, runs the picked item and closes', () => {
    const onPick = vi.fn();
    render(<ZaloFeatureMenu items={[{ key: 'drawing', label: 'Vẽ hình', color: '#e91e8c', icon: null, onPick }]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Tính năng khác' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Vẽ hình' }));
    expect(onPick).toHaveBeenCalled();
    expect(screen.queryByRole('menu')).toBeNull();
  });
});
