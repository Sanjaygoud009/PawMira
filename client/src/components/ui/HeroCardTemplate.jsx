import React from 'react';

export default function HeroCardTemplate({
  rescuerName = '',
  animalText = '',
  locationText = '',
  dateText = '',
  hearts = 0,
  photoSrc = '/logo.png',
}) {
  return (
    <div
      id="rescue-hero-card"
      className="relative bg-white overflow-hidden select-none"
      style={{ width: '1080px', height: '1920px' }}
    >
      {/* LAYER 1 — Selected photo inside the frame (z-1) */}
      <div
        className="absolute overflow-hidden flex items-center justify-center bg-slate-900"
        style={{
          zIndex: 1,
          top: '610px',
          left: '105px',
          width: '870px',
          height: '640px',
        }}
      >
        {photoSrc ? (
          <img
            src={photoSrc}
            alt="Rescue Hero"
            className="w-full h-full object-cover"
            crossOrigin="anonymous"
          />
        ) : (
          <div className="w-full h-full flex flex-col items-center justify-center bg-slate-800 text-slate-300">
            <span className="text-3xl font-bold">PawMira Rescue Hero</span>
          </div>
        )}
      </div>

      {/* LAYER 2 — Transparent PNG frame & badges on top (z-10) */}
      <img
        src="/rescue-hero-template.png"
        alt="PawMira Rescue Hero Template"
        className="absolute inset-0 w-full h-full object-cover pointer-events-none"
        style={{ zIndex: 10 }}
      />

      {/* LAYER 3 — Dynamic text values (z-20) */}
      <div className="absolute inset-0 font-sans pointer-events-none" style={{ zIndex: 20 }}>
        {/* Hearts Earned — centred inside the heart badge above 'HEARTS EARNED' */}
        <div
          className="absolute flex items-center justify-center text-white font-black"
          style={{
            top: '1085px',
            left: '20px',
            width: '240px',
            height: '100px',
            fontSize: '58px',
            lineHeight: 1,
            textShadow: '0 2px 8px rgba(0,0,0,0.5)',
          }}
        >
          {hearts ?? 0}
        </div>

        {/* RESCUER — value below label and above dashed divider line */}
        <div
          className="absolute flex items-center"
          style={{
            top: '1395px',
            left: '200px',
            width: '280px',
            height: '52px',
            fontSize: '28px',
            fontWeight: 700,
            color: '#1a1a1a',
          }}
        >
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', textTransform: 'capitalize', width: '100%' }}>
            {rescuerName}
          </span>
        </div>

        {/* ANIMAL / RESCUE — value below label and above card bottom */}
        <div
          className="absolute flex items-center"
          style={{
            top: '1548px',
            left: '200px',
            width: '280px',
            height: '52px',
            fontSize: '28px',
            fontWeight: 700,
            color: '#1a1a1a',
          }}
        >
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', textTransform: 'capitalize', width: '100%' }}>
            {animalText}
          </span>
        </div>

        {/* LOCATION — value below label, to the right of pin icon and above dashed line */}
        <div
          className="absolute flex items-center"
          style={{
            top: '1395px',
            left: '700px',
            width: '260px',
            height: '52px',
            fontSize: '24px',
            fontWeight: 700,
            color: '#1a1a1a',
          }}
        >
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', textTransform: 'capitalize', width: '100%' }}>
            {locationText}
          </span>
        </div>

        {/* DATE — value below label, to the right of calendar icon and above card bottom */}
        <div
          className="absolute flex items-center"
          style={{
            top: '1548px',
            left: '700px',
            width: '260px',
            height: '52px',
            fontSize: '24px',
            fontWeight: 700,
            color: '#1a1a1a',
          }}
        >
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', textTransform: 'uppercase', width: '100%' }}>
            {dateText}
          </span>
        </div>
      </div>
    </div>
  );
}
