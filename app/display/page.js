"use client";

import { useEffect, useRef, useState } from "react";
import { Clock3 } from "lucide-react";
import { clinicNameOf, createdOnLocalDayFilter, displayImageUrl, ensurePocketBase, localDateKey, localDayRange, pb, ticketsOnLocalDate, todayDateKey, TICKET_STATUS } from "@/lib/pb";
import { armDisplayAudio, playCallAnnouncement, primeDisplayAudio, watchDisplayAudio } from "@/lib/sounds";
import { BrandMark } from "../BrandMark";

const DISPLAY_SLOTS = [
  { label: "عيادة الأسنان 1", names: ["عيادة الاسنان رقم 1"] },
  { label: "عيادة الأسنان 2", names: ["عيادة الاسنان رقم 2"] },
  { label: "عيادة الأسنان 3", names: ["عيادة الاسنان رقم 3"] },
  { label: "الباطنيه", names: ["عيادة الباطنة"] },
  { label: "النساء والولادة", names: ["عيادة النساء و الولادة", "عيادة النساء والولادة"] },
  { label: "المختبر & اشعه", names: ["المختبر", "المختبر & اشعه", "المختبر & الاشعه", "المختبر والاشعه"] },
];

function normalizeClinicName(value) {
  return String(value || "")
    .replace(/[أإآ]/g, "ا")
    .replace(/ة/g, "ه")
    .replace(/\s*و\s*/g, "و")
    .replace(/\s+/g, " ")
    .trim();
}

function clinicForSlot(clinics, slot) {
  const names = slot.names.map(normalizeClinicName);
  return clinics.find((clinic) => names.includes(normalizeClinicName(clinic.name))) || null;
}

function calledNumbersForSlot(clinics, calledTickets, slot) {
  const clinic = clinicForSlot(clinics, slot);
  if (!clinic) return [];
  return calledTickets
    .filter((ticket) => ticket.clinic_id === clinic.id && ticket.called_at)
    .sort((left, right) => Number(left.ticket_number) - Number(right.ticket_number));
}

function useClock() {
  const [now, setNow] = useState(null);
  useEffect(() => {
    const tick = () => setNow(new Date());
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

export default function DisplayPage() {
  const [callingTickets, setCallingTickets] = useState([]);
  const [calledTickets, setCalledTickets] = useState([]);
  const [clinics, setClinics] = useState([]);
  const [isNewCall, setIsNewCall] = useState(false);
  const [overlayCall, setOverlayCall] = useState(null);
  const [soundReady, setSoundReady] = useState(false);
  const [images, setImages] = useState([]);
  const [currentImageIndex, setCurrentImageIndex] = useState(0);
  const overlayTimer = useRef(null);
  const overlayToken = useRef(0);
  const callLoops = useRef(new Map());
  const callQueue = useRef(Promise.resolve());
  const announcedKeys = useRef(new Set());
  const unheardCall = useRef(null);
  const lastCallKey = useRef("");
  const lastAnnouncedId = useRef("");
  const announcedCalledAt = useRef(new Map());
  const clinicsRef = useRef([]);
  const latestUpdate = useRef("");
  const primed = useRef(false);

  function noteUpdate(updated) {
    if (!updated) return;
    if (!latestUpdate.current || new Date(updated).getTime() > new Date(latestUpdate.current).getTime()) {
      latestUpdate.current = updated;
    }
  }
  const clock = useClock();
  clinicsRef.current = clinics;

  const currentImage = images[currentImageIndex] || null;
  const imageSrc = currentImage ? displayImageUrl(currentImage) : "";

  async function loadImages() {
    try {
      await ensurePocketBase();
      const records = await pb.collection("display_images").getFullList({ sort: "-created" });
      setImages(records);
      setCurrentImageIndex(0);
    } catch (err) {
      console.error("Error fetching display images:", err);
    }
  }

  async function fetchQueue() {
    await ensurePocketBase();
    const today = todayDateKey();
    const { start, end } = localDayRange(today);
    const [calling, called, clinicRecords] = await Promise.all([
      pb.collection("tickets").getFullList({
        filter: `status = "${TICKET_STATUS.calling}" && ${createdOnLocalDayFilter(today)}`,
        sort: "-updated",
        expand: "clinic_id",
      }),
      pb.collection("tickets").getFullList({
        filter: `called_at >= "${start}" && called_at < "${end}"`,
        sort: "-called_at",
        expand: "clinic_id",
      }),
      pb.collection("clinics").getFullList({ sort: "name" }),
    ]);
    return {
      calling: ticketsOnLocalDate(calling),
      called: called.filter((ticket) => localDateKey(ticket.called_at) === today),
      clinics: clinicRecords,
    };
  }

  function stopCallLoop(ticketId) {
    if (!ticketId) return;
    const loop = callLoops.current.get(ticketId);
    if (!loop) return;
    loop.cancelled = true;
    if (loop.timer) clearTimeout(loop.timer);
    callLoops.current.delete(ticketId);
  }

  function showCallOverlay(ticketNumber, clinicName) {
    const token = ++overlayToken.current;
    setOverlayCall({ ticketNumber, clinicName });
    setIsNewCall(true);
    if (overlayTimer.current) clearTimeout(overlayTimer.current);
    overlayTimer.current = setTimeout(() => {
      if (overlayToken.current !== token) return;
      setIsNewCall(false);
      setOverlayCall(null);
    }, 30000);
  }

  function armCallLoop(ticketNumber, clinicName, ticketId) {
    stopCallLoop(ticketId);
    const loop = { cancelled: false, timer: null, startedAt: Date.now(), plays: 1 };
    callLoops.current.set(ticketId, loop);
    const schedule = () => {
      if (loop.cancelled || callLoops.current.get(ticketId) !== loop) return;
      if (loop.plays >= 4) {
        stopCallLoop(ticketId);
        return;
      }
      loop.timer = setTimeout(async () => {
        if (loop.cancelled || callLoops.current.get(ticketId) !== loop) return;
        const played = Boolean(await playCallAnnouncement(ticketNumber, clinicName));
        if (loop.cancelled || callLoops.current.get(ticketId) !== loop) return;
        if (played) {
          loop.plays += 1;
          showCallOverlay(ticketNumber, clinicName);
        }
        if (loop.plays >= 4) {
          stopCallLoop(ticketId);
          return;
        }
        schedule();
      }, 20000);
    };
    return schedule;
  }

  function startCallOverlay(ticketNumber, clinicName, callKey, ticketId) {
    if (callKey && announcedKeys.current.has(callKey)) return;
    if (callKey) {
      announcedKeys.current.add(callKey);
      lastCallKey.current = callKey;
    }
    if (ticketId) lastAnnouncedId.current = ticketId;

    showCallOverlay(ticketNumber, clinicName);
    const continueLoop = ticketId ? armCallLoop(ticketNumber, clinicName, ticketId) : () => {};

    const announcement = { ticketNumber, clinicName, callKey, playing: false, continueLoop };
    callQueue.current = callQueue.current
      .then(async () => {
        const played = Boolean(await playCallAnnouncement(ticketNumber, clinicName));
        if (played) {
          if (unheardCall.current?.callKey === callKey) unheardCall.current = null;
          continueLoop();
          return;
        }
        unheardCall.current = announcement;
      })
      .catch((err) => {
        unheardCall.current = announcement;
        console.error("Error playing call announcement:", err);
      });
  }

  function isEntryUpdate(record, calledAt) {
    const previousCalledAt = announcedCalledAt.current.get(record.id) || "";
    return Boolean(record.entered_at) && record.id === lastAnnouncedId.current && previousCalledAt === (calledAt || "");
  }

  async function announceCall(record) {
    if (!record || record.status !== TICKET_STATUS.calling) return;
    noteUpdate(record.updated);
    const callKey = `${record.id}:${record.called_at || record.updated}`;
    if (announcedKeys.current.has(callKey) || lastCallKey.current === callKey) return;
    if (isEntryUpdate(record, record.called_at)) {
      announcedKeys.current.add(callKey);
      lastCallKey.current = callKey;
      return;
    }
    const knownClinic = clinicsRef.current.find((clinic) => clinic.id === record.clinic_id);
    let clinicName = record.expand?.clinic_id?.name || knownClinic?.name || clinicNameOf(record) || "العيادة";
    let calledAt = record.called_at || "";
    if (!record.expand?.clinic_id && !knownClinic?.name) {
      try {
        const updatedTicket = await Promise.race([
          pb.collection("tickets").getOne(record.id, { expand: "clinic_id" }),
          new Promise((_, reject) => setTimeout(() => reject(new Error("clinic-timeout")), 1500)),
        ]);
        clinicName = clinicNameOf(updatedTicket) || clinicName;
        calledAt = updatedTicket.called_at || calledAt;
        if (isEntryUpdate(updatedTicket, calledAt)) {
          announcedKeys.current.add(callKey);
          lastCallKey.current = callKey;
          return;
        }
      } catch (err) {
        console.error("Error fetching expanded clinic info:", err);
      }
    }
    announcedCalledAt.current.set(record.id, calledAt);
    startCallOverlay(record.ticket_number, clinicName, callKey, record.id);
  }

  useEffect(() => {
    let cancelled = false;
    const replay = () => {
      const pending = unheardCall.current;
      if (!pending || pending.playing) return;
      pending.playing = true;
      playCallAnnouncement(pending.ticketNumber, pending.clinicName).then((played) => {
        if (unheardCall.current !== pending) return;
        if (played) {
          unheardCall.current = null;
          pending.continueLoop?.();
        } else pending.playing = false;
      });
    };
    const markReady = () => {
      if (cancelled) return;
      setSoundReady(true);
      replay();
    };
    const stopWatch = watchDisplayAudio(markReady);
    armDisplayAudio();
    primeDisplayAudio();
    const unlock = () => {
      primeDisplayAudio().then((ok) => {
        if (ok) markReady();
      });
    };
    window.addEventListener("pointerdown", unlock, true);
    window.addEventListener("keydown", unlock, true);
    window.addEventListener("touchstart", unlock, true);
    return () => {
      cancelled = true;
      stopWatch();
      window.removeEventListener("pointerdown", unlock, true);
      window.removeEventListener("keydown", unlock, true);
      window.removeEventListener("touchstart", unlock, true);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const unsub = { tickets: null, images: null };

    async function applyQueue(announce) {
      try {
        const { calling, called, clinics: clinicRecords } = await fetchQueue();
        if (cancelled) return;
        setCallingTickets(calling);
        setCalledTickets(called);
        setClinics(clinicRecords);
        const stillCalling = new Set(calling.filter((ticket) => !ticket.entered_at).map((ticket) => ticket.id));
        Array.from(callLoops.current.entries()).forEach(([ticketId, loop]) => {
          if (stillCalling.has(ticketId) || Date.now() - loop.startedAt < 5000) return;
          stopCallLoop(ticketId);
        });
        const top = calling[0];
        if (!primed.current) {
          primed.current = true;
          calling.forEach((ticket) => {
            const callKey = `${ticket.id}:${ticket.called_at || ticket.updated}`;
            announcedKeys.current.add(callKey);
            announcedCalledAt.current.set(ticket.id, ticket.called_at || "");
            noteUpdate(ticket.updated);
          });
          if (top) {
            lastCallKey.current = `${top.id}:${top.called_at || top.updated}`;
            lastAnnouncedId.current = top.id;
          }
          return;
        }
        if (announce) {
          const pending = [...calling].sort(
            (left, right) => new Date(left.called_at || left.updated) - new Date(right.called_at || right.updated),
          );
          for (const ticket of pending) {
            const callKey = `${ticket.id}:${ticket.called_at || ticket.updated}`;
            if (!announcedKeys.current.has(callKey)) await announceCall(ticket);
          }
        }
      } catch (err) {
        console.error("Error fetching display tickets:", err);
      }
    }

    async function connectDisplay() {
      await ensurePocketBase();
      if (cancelled) return;
      await loadImages();
      await applyQueue(false);
      if (cancelled) return;

      unsub.tickets = await pb.collection("tickets").subscribe("*", async (event) => {
        const record = event?.record;
        if (record?.id && (record.entered_at || record.status !== TICKET_STATUS.calling)) {
          stopCallLoop(record.id);
        }
        if (record?.status === TICKET_STATUS.calling && !record.entered_at) await announceCall(record);
        await applyQueue(false);
      });
      unsub.images = await pb.collection("display_images").subscribe("*", () => {
        loadImages();
      });
    }

    connectDisplay();
    const poll = setInterval(() => applyQueue(true), 15000);

    return () => {
      cancelled = true;
      clearInterval(poll);
      if (overlayTimer.current) clearTimeout(overlayTimer.current);
      callLoops.current.forEach((loop) => {
        loop.cancelled = true;
        if (loop.timer) clearTimeout(loop.timer);
      });
      callLoops.current.clear();
      if (typeof unsub.tickets === "function") unsub.tickets();
      else pb.collection("tickets").unsubscribe("*");
      if (typeof unsub.images === "function") unsub.images();
      else pb.collection("display_images").unsubscribe("*");
    };
  }, []);

  useEffect(() => {
    if (images.length <= 1) return;
    const interval = setInterval(() => {
      setCurrentImageIndex((prev) => (prev + 1) % images.length);
    }, 8000);
    return () => clearInterval(interval);
  }, [images]);

  return (
    <main className="display-screen relative h-screen w-screen overflow-hidden bg-display font-sans text-white" dir="rtl">
      <div className="flex h-full w-full flex-row">
        <aside className="flex h-full w-[clamp(22rem,34vw,40rem)] shrink-0 flex-col border-sky-900/60 bg-[#143140] p-5 lg:border-l xl:p-6">
          <header className="mb-4 flex items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-3">
              <BrandMark size="sm" />
              <h1 className="truncate text-xl font-black xl:text-2xl">العيادات</h1>
            </div>
            <p className="inline-flex items-center gap-2 rounded-full bg-sky-900/50 px-3 py-1.5 text-sky-200">
              <Clock3 size={16} />
              {clock
                ? clock.toLocaleTimeString("ar-SA", { hour: "2-digit", minute: "2-digit" })
                : "--:--"}
            </p>
          </header>
          <div className="grid min-h-0 flex-1 grid-cols-2 grid-rows-3 gap-3">
            {DISPLAY_SLOTS.map((slot) => {
              const numbers = calledNumbersForSlot(clinics, calledTickets, slot);
              const latest = [...numbers].sort(
                (left, right) => new Date(right.called_at) - new Date(left.called_at),
              )[0]?.ticket_number || "";
              return (
                <article
                  key={slot.label}
                  className="flex min-h-0 flex-col items-center justify-center rounded-2xl border border-sky-300/50 bg-display px-3 text-center"
                >
                  <span className="text-5xl font-black leading-none text-white xl:text-6xl">
                    {latest || "—"}
                  </span>
                  <span className="mt-3 line-clamp-2 text-lg font-bold leading-6 text-sky-100">
                    {slot.label}
                  </span>
                </article>
              );
            })}
          </div>
        </aside>

        <section className="relative flex h-full min-w-0 flex-1 items-center justify-center overflow-hidden bg-black">
          {imageSrc ? (
            <img src={imageSrc} alt="" className="h-full w-full object-contain object-center" />
          ) : (
            <div className="flex h-full w-full flex-col items-center justify-center bg-gradient-to-br from-display via-sky-900 to-[#0b1c24] p-10 text-center">
              <p className="text-4xl font-black">مجمع انوار خيبر الطبي العام</p>
              <p className="mt-4 max-w-2xl text-xl text-sky-100">
                أضف صوراً توعوية من صفحة إدارة الصور حتى تظهر هنا على الشاشة.
              </p>
            </div>
          )}

          {isNewCall && overlayCall ? (
            <section className="absolute inset-0 z-20 flex flex-col items-center justify-center bg-display/92 p-6 text-center sm:p-10">
              <p className="text-3xl font-semibold text-sky-200 sm:text-4xl">نداء رقم جديد</p>
              <p className="call-pulse my-6 text-[clamp(7rem,22vw,16rem)] leading-none font-black tracking-wide text-white">
                {overlayCall.ticketNumber}
              </p>
              <p className="rounded-3xl bg-sky-700 px-8 py-5 text-3xl font-bold sm:px-10 sm:text-5xl">
                الرجاء التوجه إلى {overlayCall.clinicName}
              </p>
            </section>
          ) : null}
        </section>
      </div>
      {soundReady ? null : (
        <button
          type="button"
          className="absolute inset-0 z-30 flex cursor-pointer flex-col items-center justify-center bg-[#0b1c24]/90 p-8 text-center"
        >
          <p className="text-4xl font-black sm:text-5xl">اضغط الشاشة لتفعيل الصوت</p>
          <p className="mt-4 max-w-2xl text-xl text-sky-100 sm:text-2xl">
            ضغطة واحدة فقط. بعد ذلك يشتغل النداء لوحده حتى إغلاق الشاشة.
          </p>
        </button>
      )}
    </main>
  );
}
