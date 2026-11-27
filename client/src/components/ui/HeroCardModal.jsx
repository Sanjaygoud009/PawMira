import React, { useState, useEffect, useRef } from 'react';
import { X, Upload, Share2, Download, Image as ImageIcon, Check, User, MapPin, Calendar, Heart, ShieldCheck } from 'lucide-react';
import toast from 'react-hot-toast';
import html2canvas from 'html2canvas';
import api from '../../utils/api';
import HeroCardTemplate from './HeroCardTemplate';

export default function HeroCardModal({ report, user, onClose }) {
  const [hearts, setHearts] = useState(10);
  const [loading, setLoading] = useState(true);
  const [generating, setGenerating] = useState(false);

  // Determine smart defaults
  const getInitialAnimalText = () => {
    const desc = (report.description || '').toLowerCase();
    let detected = '';
    if (desc.includes('puppy') || desc.includes('pup')) detected = 'Puppy';
    else if (desc.includes('dog')) detected = 'Dog';
    else if (desc.includes('kitten') || desc.includes('kitty')) detected = 'Kitten';
    else if (desc.includes('cat')) detected = 'Cat';
    else if (desc.includes('cow') || desc.includes('calf')) detected = 'Cow';
    else if (desc.includes('bird') || desc.includes('pigeon')) detected = 'Bird';

    const issue = report.issue_type ? report.issue_type.replace(/_/g, ' ') : '';
    const capitalize = (str) => str ? str.charAt(0).toUpperCase() + str.slice(1) : '';

    if (detected && issue) {
      return `${detected} (${capitalize(issue)})`;
    }
    if (detected) {
      return `${detected} Rescue`;
    }
    if (issue) {
      return `${capitalize(issue)} Rescue`;
    }
    return 'Animal Rescue';
  };

  const getInitialLocation = () => {
    if (report.address && report.address.trim()) {
      return report.address.trim();
    }
    return 'Local Rescue Area';
  };

  const getInitialDate = () => {
    const rawDate = report.history?.find(h => h.status === 'safe')?.updated_at ||
      report.updated_at ||
      report.created_at ||
      Date.now();
    return new Date(rawDate).toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric'
    });
  };

  // Editable Card State
  const [rescuerName, setRescuerName] = useState(user?.name || report.resolved_by_name || 'Rescue Hero');
  const [animalText, setAnimalText] = useState(getInitialAnimalText());
  const [locationText, setLocationText] = useState(getInitialLocation());
  const [dateText, setDateText] = useState(getInitialDate());

  // Photo options
  const [activePhotoType, setActivePhotoType] = useState(
    report.resolution_image_url ? 'resolution' : report.image_url ? 'emergency' : 'custom'
  );
  const [customPhotoUrl, setCustomPhotoUrl] = useState(null);
  const [selectedPhotoDataUrl, setSelectedPhotoDataUrl] = useState(
    report.resolution_image_url || report.image_url || '/logo.png'
  );

  const fileInputRef = useRef(null);
  const previewRef = useRef(null);
  const [scale, setScale] = useState(0.28);

  // Helper to convert remote URL to data URL to prevent html2canvas CORS issues
  const convertToDataUrl = async (url) => {
    if (!url || url.startsWith('data:') || url.startsWith('blob:')) return url;
    try {
      const res = await fetch(url, { mode: 'cors' });
      const blob = await res.blob();
      return new Promise((resolve) => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(reader.result);
        reader.readAsDataURL(blob);
      });
    } catch (e) {
      console.warn('Failed to convert to data URL, using fallback URL:', e);
      return url;
    }
  };

  // Prevent body scroll when modal is open
  useEffect(() => {
    const originalOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = originalOverflow;
    };
  }, []);

  // Calculate dynamic scale for preview
  useEffect(() => {
    if (!previewRef.current) return;
    const observer = new ResizeObserver(entries => {
      for (let entry of entries) {
        setScale(entry.contentRect.width / 1080);
      }
    });
    observer.observe(previewRef.current);
    return () => observer.disconnect();
  }, []);

  // Fetch hearts earned from backend
  useEffect(() => {
    let isMounted = true;
    const fetchHearts = async () => {
      try {
        const res = await api.get(`/reports/${report._id}/hearts-earned`);
        if (isMounted && res.data?.hearts !== undefined) {
          setHearts(res.data.hearts);
        }
      } catch (err) {
        console.warn('Hearts earned lookup fallback to 10:', err);
        if (isMounted) setHearts(10);
      } finally {
        if (isMounted) setLoading(false);
      }
    };
    fetchHearts();
    return () => { isMounted = false; };
  }, [report._id]);

  // Handle Photo switching & CORS conversion
  useEffect(() => {
    let target = '/logo.png';
    if (activePhotoType === 'resolution' && report.resolution_image_url) {
      target = report.resolution_image_url;
    } else if (activePhotoType === 'emergency' && report.image_url) {
      target = report.image_url;
    } else if (activePhotoType === 'custom' && customPhotoUrl) {
      target = customPhotoUrl;
    }

    convertToDataUrl(target).then(dataUrl => {
      setSelectedPhotoDataUrl(dataUrl);
    });
  }, [activePhotoType, customPhotoUrl, report.resolution_image_url, report.image_url]);

  const handlePhotoUpload = (e) => {
    const file = e.target.files[0];
    if (!file) return;

    if (file.size > 10 * 1024 * 1024) {
      toast.error('Image size must be less than 10MB');
      return;
    }

    const reader = new FileReader();
    reader.onload = (event) => {
      setCustomPhotoUrl(event.target.result);
      setActivePhotoType('custom');
      toast.success('Photo uploaded successfully!');
    };
    reader.readAsDataURL(file);
  };

  const exportCanvas = async () => {
    const element = document.getElementById('rescue-hero-card');
    if (!element) return null;

    try {
      if (document.fonts && document.fonts.ready) {
        await document.fonts.ready;
      }

      // Wait for all images inside container to load
      const images = Array.from(element.querySelectorAll('img'));
      await Promise.all(images.map(img => {
        if (img.complete) return Promise.resolve();
        return new Promise((resolve) => {
          img.onload = resolve;
          img.onerror = resolve;
        });
      }));

      await new Promise(r => setTimeout(r, 150));

      const canvas = await html2canvas(element, {
        scale: 1, // Capture at 1080x1920 exactly
        useCORS: true,
        allowTaint: false,
        backgroundColor: '#ffffff'
      });

      return canvas.toDataURL('image/png');
    } catch (err) {
      console.error('Canvas export error:', err);
      toast.error('Failed to generate image. Please try again.');
      return null;
    }
  };

  const handleShare = async () => {
    setGenerating(true);
    const dataUrl = await exportCanvas();
    setGenerating(false);
    
    if (!dataUrl) return;

    try {
      const res = await fetch(dataUrl);
      const blob = await res.blob();
      const filename = `Rescue-Hero-${rescuerName.replace(/\s+/g, '-')}.png`;
      const file = new File([blob], filename, { type: 'image/png' });

      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({
          title: `Rescue Hero Card - ${rescuerName}`,
          text: `Celebrating a life saved on PawMira! 🐾`,
          files: [file]
        });
        toast.success('Thanks for sharing!');
      } else {
        handleDownloadDataUrl(dataUrl);
      }
    } catch (err) {
      if (err.name !== 'AbortError') {
        console.error('[SHARE_ERROR]', err);
        handleDownloadDataUrl(dataUrl);
      }
    }
  };

  const handleDownload = async () => {
    setGenerating(true);
    const dataUrl = await exportCanvas();
    setGenerating(false);

    if (dataUrl) {
      handleDownloadDataUrl(dataUrl);
    }
  };

  const handleDownloadDataUrl = (dataUrl) => {
    const link = document.createElement('a');
    link.download = `PawMira-Rescue-Hero-${rescuerName.replace(/\s+/g, '-')}.png`;
    link.href = dataUrl;
    link.click();
    toast.success('Hero Card downloaded successfully!');
  };

  if (loading) {
    return (
      <div className="fixed inset-0 bg-black/70 z-50 flex items-center justify-center p-4 backdrop-blur-sm">
        <div className="bg-white rounded-3xl p-8 flex flex-col items-center gap-4 shadow-2xl">
          <div className="w-10 h-10 border-4 border-primary border-t-transparent rounded-full animate-spin"></div>
          <p className="text-sm font-bold text-text-dark">Loading your Rescue Hero Card...</p>
        </div>
      </div>
    );
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-sm p-3 sm:p-6 overflow-y-auto">
      
      {/* Off-screen actual rendering container for exact 1080x1920 capture */}
      <div className="fixed top-0 left-0 -z-[9999] opacity-0 pointer-events-none w-0 h-0 overflow-visible">
        <HeroCardTemplate 
          rescuerName={rescuerName}
          animalText={animalText}
          locationText={locationText}
          dateText={dateText}
          hearts={hearts}
          photoSrc={selectedPhotoDataUrl}
        />
      </div>

      <div className="w-full max-w-5xl flex flex-col lg:flex-row gap-6 items-center lg:items-stretch justify-center my-auto">
        
        {/* Preview Container (Scaled Down for Viewport) */}
        <div 
          ref={previewRef} 
          className="relative w-full max-w-[320px] sm:max-w-[360px] lg:max-w-[390px] shrink-0 bg-neutral/20 rounded-3xl overflow-hidden shadow-2xl flex items-center justify-center aspect-[9/16] border-2 border-white/10"
        >
          <div 
            className="origin-top-left absolute top-0 left-0 pointer-events-none select-none" 
            style={{ 
              transform: `scale(${scale})`, 
              width: '1080px', 
              height: '1920px' 
            }}
          >
            <HeroCardTemplate 
              rescuerName={rescuerName}
              animalText={animalText}
              locationText={locationText}
              dateText={dateText}
              hearts={hearts}
              photoSrc={selectedPhotoDataUrl}
            />
          </div>
        </div>

        {/* Controls Container */}
        <div className="bg-white w-full max-w-xl p-5 sm:p-7 rounded-3xl shadow-2xl flex flex-col justify-between relative overflow-y-auto max-h-[90vh]">
          
          <button 
            onClick={onClose}
            className="absolute top-4 right-4 p-2 text-text-light hover:text-error hover:bg-error/10 rounded-full transition-colors"
            title="Close"
          >
            <X size={22} />
          </button>

          <div className="space-y-4">
            <div>
              <div className="inline-flex items-center gap-1.5 px-3 py-1 bg-primary/10 text-primary text-xs font-bold rounded-full mb-2">
                <Heart size={14} className="fill-primary" /> {hearts} Hearts Earned
              </div>
              <h2 className="text-2xl font-black text-text-dark tracking-tight">Your Rescue Hero Card</h2>
              <p className="text-xs text-text-light font-medium mt-0.5">
                Customize your details and select the photo to showcase before downloading or sharing!
              </p>
            </div>

            {/* Photo Selection */}
            <div className="p-3.5 bg-neutral/40 rounded-2xl border border-neutral-dark/30 space-y-2.5">
              <span className="text-xs font-bold text-text-dark uppercase tracking-wider block">
                Select Card Photo
              </span>
              
              <div className="grid grid-cols-3 gap-2">
                {/* 1. Rescued Animal Proof Photo */}
                {report.resolution_image_url && (
                  <button
                    type="button"
                    onClick={() => setActivePhotoType('resolution')}
                    className={`relative rounded-xl overflow-hidden aspect-video border-2 transition-all flex flex-col items-center justify-center text-center p-1 ${
                      activePhotoType === 'resolution' ? 'border-primary ring-2 ring-primary/20 bg-primary/5' : 'border-neutral-dark/40 hover:border-neutral-dark'
                    }`}
                  >
                    <img 
                      src={report.resolution_image_url} 
                      alt="Rescued Proof" 
                      className="absolute inset-0 w-full h-full object-cover" 
                    />
                    <div className="absolute inset-0 bg-black/40 flex items-center justify-center">
                      <span className="text-[10px] font-bold text-white px-1 leading-tight drop-shadow">Rescued Proof</span>
                    </div>
                    {activePhotoType === 'resolution' && (
                      <div className="absolute top-1 right-1 bg-primary text-white rounded-full p-0.5 shadow">
                        <Check size={10} strokeWidth={3} />
                      </div>
                    )}
                  </button>
                )}

                {/* 2. Initial Emergency Photo */}
                {report.image_url && (
                  <button
                    type="button"
                    onClick={() => setActivePhotoType('emergency')}
                    className={`relative rounded-xl overflow-hidden aspect-video border-2 transition-all flex flex-col items-center justify-center text-center p-1 ${
                      activePhotoType === 'emergency' ? 'border-primary ring-2 ring-primary/20 bg-primary/5' : 'border-neutral-dark/40 hover:border-neutral-dark'
                    }`}
                  >
                    <img 
                      src={report.image_url} 
                      alt="Emergency Report" 
                      className="absolute inset-0 w-full h-full object-cover" 
                    />
                    <div className="absolute inset-0 bg-black/40 flex items-center justify-center">
                      <span className="text-[10px] font-bold text-white px-1 leading-tight drop-shadow">Initial Emergency</span>
                    </div>
                    {activePhotoType === 'emergency' && (
                      <div className="absolute top-1 right-1 bg-primary text-white rounded-full p-0.5 shadow">
                        <Check size={10} strokeWidth={3} />
                      </div>
                    )}
                  </button>
                )}

                {/* 3. Upload Custom Photo */}
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className={`relative rounded-xl overflow-hidden aspect-video border-2 border-dashed transition-all flex flex-col items-center justify-center text-center p-1 ${
                    activePhotoType === 'custom' && customPhotoUrl
                      ? 'border-primary ring-2 ring-primary/20 bg-primary/5' 
                      : 'border-primary/40 bg-white hover:bg-primary/5'
                  }`}
                >
                  {customPhotoUrl ? (
                    <>
                      <img 
                        src={customPhotoUrl} 
                        alt="Custom Upload" 
                        className="absolute inset-0 w-full h-full object-cover" 
                      />
                      <div className="absolute inset-0 bg-black/40 flex items-center justify-center">
                        <span className="text-[10px] font-bold text-white px-1 leading-tight drop-shadow">My Photo</span>
                      </div>
                      <div className="absolute top-1 right-1 bg-primary text-white rounded-full p-0.5 shadow">
                        <Check size={10} strokeWidth={3} />
                      </div>
                    </>
                  ) : (
                    <div className="flex flex-col items-center gap-1 text-primary">
                      <Upload size={16} />
                      <span className="text-[10px] font-bold">Upload Mine</span>
                    </div>
                  )}
                </button>
              </div>

              <input 
                type="file" 
                accept="image/*" 
                className="hidden" 
                ref={fileInputRef}
                onChange={handlePhotoUpload}
              />
            </div>

            {/* Editable Details Form */}
            <div className="space-y-3">
              <span className="text-xs font-bold text-text-dark uppercase tracking-wider block">
                Edit Card Details
              </span>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {/* Rescuer Name */}
                <div className="space-y-1">
                  <label className="text-[11px] font-bold text-text-dark flex items-center gap-1">
                    <User size={12} className="text-primary" /> Rescuer Name
                  </label>
                  <input
                    type="text"
                    maxLength={28}
                    value={rescuerName}
                    onChange={(e) => setRescuerName(e.target.value)}
                    className="w-full text-xs font-semibold px-3 py-2 bg-neutral/30 border border-neutral-dark/40 rounded-xl focus:outline-none focus:border-primary focus:bg-white transition-colors"
                    placeholder="e.g. Sanjay"
                  />
                </div>

                {/* Animal / Rescue */}
                <div className="space-y-1">
                  <label className="text-[11px] font-bold text-text-dark flex items-center gap-1">
                    <ShieldCheck size={12} className="text-primary" /> Animal / Rescue
                  </label>
                  <input
                    type="text"
                    maxLength={28}
                    value={animalText}
                    onChange={(e) => setAnimalText(e.target.value)}
                    className="w-full text-xs font-semibold px-3 py-2 bg-neutral/30 border border-neutral-dark/40 rounded-xl focus:outline-none focus:border-primary focus:bg-white transition-colors"
                    placeholder="e.g. Dog Rescue or Indie Pup"
                  />
                </div>

                {/* Location */}
                <div className="space-y-1">
                  <label className="text-[11px] font-bold text-text-dark flex items-center gap-1">
                    <MapPin size={12} className="text-primary" /> Location
                  </label>
                  <input
                    type="text"
                    maxLength={32}
                    value={locationText}
                    onChange={(e) => setLocationText(e.target.value)}
                    className="w-full text-xs font-semibold px-3 py-2 bg-neutral/30 border border-neutral-dark/40 rounded-xl focus:outline-none focus:border-primary focus:bg-white transition-colors"
                    placeholder="e.g. Indiranagar, Bengaluru"
                  />
                </div>

                {/* Date */}
                <div className="space-y-1">
                  <label className="text-[11px] font-bold text-text-dark flex items-center gap-1">
                    <Calendar size={12} className="text-primary" /> Date
                  </label>
                  <input
                    type="text"
                    maxLength={20}
                    value={dateText}
                    onChange={(e) => setDateText(e.target.value)}
                    className="w-full text-xs font-semibold px-3 py-2 bg-neutral/30 border border-neutral-dark/40 rounded-xl focus:outline-none focus:border-primary focus:bg-white transition-colors"
                    placeholder="e.g. OCT 18, 2026"
                  />
                </div>
              </div>
            </div>
          </div>

          {/* Action Buttons */}
          <div className="flex flex-col sm:flex-row gap-3 pt-4 mt-4 border-t border-neutral-dark/30">
            <button 
              onClick={handleShare}
              disabled={generating}
              className="flex-1 flex items-center justify-center gap-2 bg-primary text-white py-3 rounded-xl font-bold hover:bg-primary-hover active:scale-95 transition-all shadow-md disabled:opacity-70 disabled:cursor-not-allowed text-sm"
            >
              {generating ? (
                <div className="w-5 h-5 border-2 border-white/30 border-t-white rounded-full animate-spin"></div>
              ) : (
                <><Share2 size={16} /> Share Story</>
              )}
            </button>
            <button 
              onClick={handleDownload}
              disabled={generating}
              className="flex-1 flex items-center justify-center gap-2 bg-text-dark text-white py-3 rounded-xl font-bold hover:bg-black active:scale-95 transition-all shadow-md disabled:opacity-70 disabled:cursor-not-allowed text-sm"
            >
              <Download size={16} /> Download Card
            </button>
          </div>

        </div>
      </div>
    </div>
  );
}
