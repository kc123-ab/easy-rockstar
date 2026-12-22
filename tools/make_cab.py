# Synthesises speaker-cabinet impulse responses (our own, no third-party IRs):
# a target magnitude curve of a guitar speaker -> minimum-phase FIR via the real cepstrum.
import numpy as np
from scipy.io import wavfile
fs=48000; N=8192
def build(points, ripple_db, seed, length):
    f=np.fft.rfftfreq(N,1/fs); f[0]=1
    px=np.log10([p[0] for p in points]); py=[p[1] for p in points]
    mag_db=np.interp(np.log10(f),px,py)
    rng=np.random.default_rng(seed)
    # cone break-up ripple above ~1.2 kHz (gives the "real speaker" character)
    rip=np.convolve(rng.standard_normal(len(f)),np.hanning(41)/np.hanning(41).sum(),'same')
    mag_db+=ripple_db*rip/np.std(rip)*np.clip((np.log10(f)-3.08)/0.5,0,1)
    mag=10**(mag_db/20)
    # minimum phase via cepstrum
    full=np.concatenate([mag,mag[-2:0:-1]])
    c=np.fft.ifft(np.log(full+1e-9)).real
    w=np.zeros(N); w[0]=1; w[1:N//2]=2; w[N//2]=1
    h=np.fft.ifft(np.exp(np.fft.fft(c*w))).real[:length]
    h*=np.hanning(2*length)[length:]**0.5  # gentle fade-out
    h/=np.sqrt(np.sum(h**2))  # unit energy
    return h.astype(np.float32), f, mag_db
# Closed-back 4x12 (rock/metal): tight lows, slight low-mid dip, strong 2.4-3.2 kHz bite, roll-off from ~4.5 kHz (-18 dB at 6.5 kHz)
closed=[(20,-40),(50,-24),(75,-8),(100,-1),(130,0),(250,-2),(420,-4),(700,-1),(1100,0),(1700,2),(2400,5),(3200,5),(3900,2),(4600,-3),(5400,-9),(6500,-18),(8000,-30),(10500,-44),(15000,-58),(24000,-70)]
# Open-back 2x12 (clean): flatter, brighter, sparkle up to ~6.5 kHz
open_=[(20,-40),(50,-18),(80,-5),(120,0),(250,0),(500,-1),(1000,0),(2000,2),(3000,4),(4200,3),(5200,0),(6500,-7),(8500,-20),(12000,-38),(24000,-60)]
for name,pts,rip,seed in [('cab-closed-4x12',closed,2.0,7),('cab-open-2x12',open_,1.5,11)]:
    h,f,m=build(pts,rip,seed,2048)
    wavfile.write(name+'.wav',fs,h)
    H=20*np.log10(np.abs(np.fft.rfft(h,N))+1e-9); H-=H[(f>900)&(f<1100)].mean()
    print(name, 'len %d (%.1f ms)'%(len(h),len(h)/fs*1000), ' response dB @ 100/400/1k/2.5k/4k/5k/6k/8k Hz:', [round(float(H[np.argmin(abs(f-q))]),1) for q in [100,400,1000,2500,4000,5000,6000,8000]])
    print('  energy in first 1 ms: %.0f%%'%(100*np.sum(h[:48]**2)))
