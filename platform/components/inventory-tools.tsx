'use client';

import { useEffect, useRef, useState } from 'react';
import { ErrorNotice } from './ui';

export function Scanner({ onScan, label = 'Сканировать камерой', barcode = false }: {
  onScan: (value: string) => void; label?: string; barcode?: boolean;
}) {
  const [active, setActive] = useState(false);
  const [error, setError] = useState<unknown>();
  const video = useRef<HTMLVideoElement>(null);
  const callback = useRef(onScan);
  callback.current = onScan;

  useEffect(() => {
    if (!active) return;
    let disposed = false;
    let stop: (() => void) | undefined;
    void (async () => {
      try {
        const { BrowserMultiFormatReader, BrowserQRCodeReader } = await import('@zxing/browser');
        if (disposed || !video.current) return;
        const reader = barcode ? new BrowserMultiFormatReader() : new BrowserQRCodeReader();
        const controls = await reader.decodeFromConstraints(
          { audio: false, video: { facingMode: { ideal: 'environment' } } }, video.current,
          (result, _error, controls) => {
            if (!disposed && result) {
              disposed = true;
              controls.stop();
              setActive(false);
              callback.current(result.getText());
            }
          },
        );
        stop = () => controls.stop();
        if (disposed) stop();
      } catch {
        if (!disposed) {
          setError(new Error('Камера недоступна. Проверьте разрешение или введите код вручную.'));
          setActive(false);
        }
      }
    })();
    return () => { disposed = true; stop?.(); };
  }, [active, barcode]);

  return <div><button className="button" type="button" onClick={() => { setError(undefined); setActive(!active); }}>
    {active ? 'Закрыть камеру' : label}</button>
    {active && <video className="inventory-camera" ref={video} muted playsInline aria-label="Изображение с камеры" />}
    <ErrorNotice error={error} />
  </div>;
}

export function Label({ path, name, subtitle, id }: { path: string; name: string; subtitle: string; id: string }) {
  const [qr, setQr] = useState('');
  const [error, setError] = useState<unknown>();
  useEffect(() => {
    let current = true;
    void import('qrcode').then(module => module.default.toDataURL(new URL(path, window.location.origin).href,
      { scale: 8, margin: 4, errorCorrectionLevel: 'M' })).then(value => {
      if (current) setQr(value);
    }).catch(error => { if (current) setError(error); });
    return () => { current = false; };
  }, [path]);

  return <div className="inventory-label"><ErrorNotice error={error} />
    {qr && <><div className="inventory-print"><img src={qr} alt="QR-код материала" width={132} height={132} />
      <div><strong>{name}</strong><p>{subtitle}</p><small>{id}</small></div>
    </div><button type="button" className="button" onClick={() => window.print()}>Печатать этикетку</button></>}
  </div>;
}

export async function compressPhoto(file: File) {
  if (file.size > 15 * 1024 * 1024) throw new Error('Выберите фото размером до 15 МБ.');
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const scale = Math.min(1, 520 / Math.max(image.width, image.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.width * scale));
    canvas.height = Math.max(1, Math.round(image.height * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Фото не удалось обработать.');
    context.fillStyle = 'white';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const jpeg = canvas.toDataURL('image/jpeg', 0.73).split(',')[1];
    if (!jpeg || jpeg.length > 200000) throw new Error('Фото слишком большое. Попробуйте уменьшить его.');
    return jpeg;
  } finally {
    URL.revokeObjectURL(url);
  }
}
