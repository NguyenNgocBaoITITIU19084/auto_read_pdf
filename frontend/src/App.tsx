import React, { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { isNewIncoming, playZaloDing } from './components/zalo/zaloSound';
import { Header } from './components/common/Header';
import { Tabs, TabId } from './components/common/Tabs';
import type { BookingPasteRequest } from './components/booking/BookingTab';
import { TableSkeleton } from './components/common/TableSkeleton';
import { ToastContainer } from './components/common/Toast';
import { extractClipboardFiles, isEditableTarget, isImageFile, isPdfFile } from './components/booking/clipboard';
import { NotificationDetailModal } from './components/common/NotificationDetailModal';
import { useMobileBridge } from './context/MobileBridgeContext';
import { useNotifications } from './context/NotificationsContext';
import { getZaloConversations } from './services/zaloApi';
import { getGmailUnreadCount } from './services/gmailApi';
import { getOutlookUnreadCount } from './services/outlookApi';
import type { FuelFocus } from './types';
import { FuelProductContext } from './components/fleet/fuelProduct';
import type { ZaloFocusRequest } from './components/zalo/ZaloTab';

const DashboardTab = lazy(() => import('./components/dashboard/DashboardTab').then((m) => ({ default: m.DashboardTab })));
const BookingTab = lazy(() => import('./components/booking/BookingTab').then((m) => ({ default: m.BookingTab })));
const VesselTab = lazy(() => import('./components/vessel/VesselTab').then((m) => ({ default: m.VesselTab })));
const ContainerTab = lazy(() => import('./components/container/ContainerTab').then((m) => ({ default: m.ContainerTab })));
const TasksTab = lazy(() => import('./components/tasks/TasksTab').then((m) => ({ default: m.TasksTab })));
const FleetTab = lazy(() => import('./components/fleet/FleetTab').then((m) => ({ default: m.FleetTab })));
const TrailerTab = lazy(() => import('./components/fleet/TrailerTab').then((m) => ({ default: m.TrailerTab })));
const FuelTab = lazy(() => import('./components/fleet/FuelTab').then((m) => ({ default: m.FuelTab })));
const ZaloTab = lazy(() => import('./components/zalo/ZaloTab').then((m) => ({ default: m.ZaloTab })));
const GmailTab = lazy(() => import('./components/gmail/GmailTab').then((m) => ({ default: m.GmailTab })));
const OutlookTab = lazy(() => import('./components/outlook/OutlookTab').then((m) => ({ default: m.OutlookTab })));
const LogsTab = lazy(() => import('./components/logs/LogsTab').then((m) => ({ default: m.LogsTab })));

export const App: React.FC = () => {
  const [fuelFocus, setFuelFocus] = useState<FuelFocus>();
  const [activeTab, setActiveTab] = useState<TabId>('dashboard');
  const activeTabRef = useRef(activeTab);
  activeTabRef.current = activeTab;
  const [drilldownKeywords, setDrilldownKeywords] = useState<{
    booking?: string;
    vessel?: string;
    container?: string;
    fleet?: string;
    trucks?: string;
    drivers?: string;
    trailers?: string;
  }>({});
  const [pasteRequest, setPasteRequest] = useState<BookingPasteRequest | null>(null);
  const pasteSeqRef = useRef(0);
  const [zaloUnreadCount, setZaloUnreadCount] = useState(0);
  const [gmailUnreadCount, setGmailUnreadCount] = useState(0);
  const [outlookUnreadCount, setOutlookUnreadCount] = useState(0);
  const [zaloThreadId, setZaloThreadId] = useState<string | undefined>(undefined);
  const [zaloFocus, setZaloFocus] = useState<ZaloFocusRequest | null>(null);

  // A photo arriving from a paired phone should surface on the Booking tab, the same way a
  // pasted/dropped image does — the user is actively capturing a booking, so jump there for them.
  const { onPhotoArrived } = useMobileBridge();
  useEffect(() => onPhotoArrived(() => setActiveTab('booking')), [onPhotoArrived]);

  const preloadTab = useCallback((tab: TabId) => {
    if (tab === 'booking') void import('./components/booking/BookingTab');
    if (tab === 'vessel') void import('./components/vessel/VesselTab');
    if (tab === 'container') void import('./components/container/ContainerTab');
    if (tab === 'tasks') void import('./components/tasks/TasksTab');
    if (tab === 'fleet' || tab === 'trucks' || tab === 'drivers') void import('./components/fleet/FleetTab');
    if (tab === 'trailers') void import('./components/fleet/TrailerTab');
    if (tab === 'fuel' || tab === 'urea') void import('./components/fleet/FuelTab');
    if (tab === 'zalo') void import('./components/zalo/ZaloTab');
    if (tab === 'gmail') void import('./components/gmail/GmailTab');
    if (tab === 'outlook') void import('./components/outlook/OutlookTab');
    if (tab === 'logs') void import('./components/logs/LogsTab');
  }, []);

  const handleNavigateTab = useCallback((tabId: TabId, searchKeyword?: string) => {
    if ((tabId === 'fuel' || tabId === 'urea') && searchKeyword) setFuelFocus(searchKeyword === 'review' ? { view: 'review' } : { id: Number(searchKeyword) });
    if (searchKeyword && tabId !== 'dashboard') {
      setDrilldownKeywords((prev) => ({
        ...prev,
        [tabId]: searchKeyword,
      }));
    }
    setActiveTab(tabId);
  }, []);

  // A desktop popup was clicked: show that notification's detail, or just open the tab it is about
  const { items: notificationItems, openDetail } = useNotifications();
  const notificationItemsRef = useRef(notificationItems);
  notificationItemsRef.current = notificationItems;
  useEffect(() => {
    const api = window.electronAPI;
    if (!api?.onNotificationNavigate) return;
    return api.onNotificationNavigate((target) => {
      if (target?.notificationId && notificationItemsRef.current.some((n) => n.id === target.notificationId)) {
        openDetail(target.notificationId);
      } else if (target?.tab) {
        handleNavigateTab(target.tab, target.query || undefined);
      }
    });
  }, [handleNavigateTab, openDetail]);

  // Keep Zalo unread badge updated on startup and incoming messages
  useEffect(() => {
    const refreshZaloUnread = () => {
      getZaloConversations('unread')
        .then((res) => setZaloUnreadCount(res.counts.unread_messages || 0))
        .catch(() => {});
    };
    refreshZaloUnread();
    getGmailUnreadCount().then(setGmailUnreadCount).catch(() => {});
    getOutlookUnreadCount().then(setOutlookUnreadCount).catch(() => {});
    const unsubMsg = window.electronAPI?.onZaloMessageReceived?.((payload: unknown) => {
      refreshZaloUnread();
      if (isNewIncoming(payload)) playZaloDing();
    });
    const unsubOpen = window.electronAPI?.onZaloOpenThread?.((data) => {
      if (data?.threadId) setZaloThreadId(data.threadId);
      setActiveTab('zalo');
    });
    return () => {
      unsubMsg?.();
      unsubOpen?.();
    };
  }, []);

  // A drill-down keyword is a one-shot hint for the tab it targets: drop it once the user leaves that
  // tab, otherwise every later visit re-applies the stale search (e.g. Vessel tab stuck on one vessel).
  useEffect(() => {
    setDrilldownKeywords((prev) => {
      const next = { ...prev };
      let changed = false;
      (Object.keys(next) as (keyof typeof next)[]).forEach((tab) => {
        if (tab !== activeTab && next[tab] !== undefined) {
          delete next[tab];
          changed = true;
        }
      });
      return changed ? next : prev;
    });
  }, [activeTab]);

  const handlePasteRequestHandled = useCallback((id: number) => {
    setPasteRequest((prev) => (prev && prev.id === id ? null : prev));
  }, []);

  // Single global paste handler: images / PDFs pasted on ANY tab go to the Booking tab.
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      if (e.defaultPrevented) return;
      const data = e.clipboardData;
      const files = extractClipboardFiles(data);
      if (files.length === 0) return; // plain text: let inputs handle it normally

      const images = files.filter((f) => isImageFile(f) && !isPdfFile(f));
      const pdfs = files.filter(isPdfFile);
      if (images.length === 0 && pdfs.length === 0) return;
      // On the Container tab a pasted photo is read as a container photo (handled by ContainerTab)
      if (activeTabRef.current === 'container' && pdfs.length === 0) return;
      // The Zalo tab attaches pasted files to the open chat itself.
      if (activeTabRef.current === 'zalo') return;

      // Pasting into a text field: when the clipboard also carries text (e.g. cells copied from
      // Excel/Word include a bitmap rendition) keep the normal text paste — unless PDFs are present.
      if (pdfs.length === 0 && isEditableTarget(e.target)) {
        const text = data?.getData('text/plain') || '';
        if (text.trim() !== '') return;
      }

      e.preventDefault();
      pasteSeqRef.current += 1;
      setPasteRequest({ id: pasteSeqRef.current, images, pdfs });
      setActiveTab('booking');
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, []);

  return (
    <div className="flex flex-col h-screen w-screen overflow-hidden bg-slate-100 dark:bg-slate-950 font-sans">
      <Header activeTab={activeTab} onNavigateTab={handleNavigateTab} />
      <NotificationDetailModal onNavigateTab={handleNavigateTab} />
      <Tabs activeTab={activeTab} onChange={setActiveTab} onHoverTab={preloadTab} zaloUnreadCount={zaloUnreadCount} gmailUnreadCount={gmailUnreadCount} outlookUnreadCount={outlookUnreadCount} />
      <main className="flex-1 overflow-hidden flex flex-col">
        <Suspense
          fallback={
            <div className="flex-1 p-4 overflow-hidden bg-white dark:bg-slate-900 m-3.5 rounded-xl border border-slate-200 dark:border-slate-800">
              <table className="min-w-full text-left text-xs border-collapse">
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
                  <TableSkeleton rowCount={8} />
                </tbody>
              </table>
            </div>
          }
        >
          {activeTab === 'dashboard' && (
            <DashboardTab onNavigateTab={handleNavigateTab} onOpenFuel={(target, product) => {
              setFuelFocus(target);
              setActiveTab(product === 'urea' ? 'urea' : 'fuel');
            }} />
          )}
          {activeTab === 'booking' && (
            <BookingTab
              initialSearchQuery={drilldownKeywords.booking}
              onNavigateTab={handleNavigateTab}
              pasteRequest={pasteRequest}
              onPasteRequestHandled={handlePasteRequestHandled}
            />
          )}
          {activeTab === 'vessel' && (
            <VesselTab initialSearchQuery={drilldownKeywords.vessel} onNavigateTab={handleNavigateTab} />
          )}
          {activeTab === 'container' && (
            <ContainerTab initialSearchQuery={drilldownKeywords.container} />
          )}
          {activeTab === 'tasks' && <TasksTab onNavigateTab={handleNavigateTab} />}
          {activeTab === 'fleet' && <FleetTab screen="vehicles" initialSearchQuery={drilldownKeywords.fleet} />}
          {activeTab === 'trucks' && <FleetTab screen="trucks" initialSearchQuery={drilldownKeywords.trucks} />}
          {activeTab === 'drivers' && <FleetTab screen="drivers" initialSearchQuery={drilldownKeywords.drivers} />}
          {activeTab === 'trailers' && <TrailerTab initialSearchQuery={drilldownKeywords.trailers} />}
          {(activeTab === 'fuel' || activeTab === 'urea') && (
            <FuelProductContext.Provider value={activeTab === 'urea' ? 'urea' : 'diesel'}>
            <FuelTab key={activeTab} focus={fuelFocus} onFocused={() => setFuelFocus(undefined)} onOpenInZalo={(threadId, messageId, createdAt, accountUid) => {
              setZaloFocus({ threadId, messageId, createdAt, accountUid, nonce: Date.now() });
              setActiveTab('zalo');
            }} />
            </FuelProductContext.Provider>
          )}
          {activeTab === 'zalo' && (
            <ZaloTab
              initialThreadId={zaloThreadId}
              onThreadHandled={() => setZaloThreadId(undefined)}
              focusMessage={zaloFocus}
              onFocusHandled={() => setZaloFocus(null)}
              onUnreadCountChange={setZaloUnreadCount}
              onNavigateTab={handleNavigateTab}
            />
          )}
          {activeTab === 'gmail' && <GmailTab onUnreadCountChange={setGmailUnreadCount} />}
          {activeTab === 'outlook' && <OutlookTab onUnreadCountChange={setOutlookUnreadCount} />}
          {activeTab === 'logs' && <LogsTab />}
        </Suspense>
      </main>
      <ToastContainer />
    </div>
  );
};

export default App;

