import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import { AppProvider } from './context/AppContext';
import { ToastProvider } from './context/ToastContext';
import { MobileBridgeProvider } from './context/MobileBridgeContext';
import { ImageQueueProvider } from './context/ImageQueueContext';
import { PhoneToImageQueue } from './components/booking/PhoneToImageQueue';
import { NotificationsProvider } from './context/NotificationsContext';
import { ContainerImageQueueProvider } from './context/ContainerImageQueueContext';
import { ConfirmProvider } from './hooks/useConfirm';
import { ErrorBoundary } from './components/common/ErrorBoundary';
import { installGlobalErrorLogging } from './services/clientLogger';
import { ZaloChatWindow } from './components/zalo/ZaloChatWindow';
import './index.css';

installGlobalErrorLogging();

// A Zalo chat pop-out window (opened from the conversation menu) loads ?zaloChat=<threadId>
// and renders only that conversation, without the app's tabs or background pollers.
const zaloChatThread = new URLSearchParams(window.location.search).get('zaloChat');

ReactDOM.createRoot(document.getElementById('root')!).render(
  zaloChatThread ? (
    <React.StrictMode>
      <ErrorBoundary>
        <ToastProvider>
          <AppProvider>
            <ConfirmProvider>
              <ImageQueueProvider>
                <ZaloChatWindow threadId={zaloChatThread} />
              </ImageQueueProvider>
            </ConfirmProvider>
          </AppProvider>
        </ToastProvider>
      </ErrorBoundary>
    </React.StrictMode>
  ) :
  <React.StrictMode>
    <ErrorBoundary>
      <ToastProvider>
        <AppProvider>
          <MobileBridgeProvider>
            <ConfirmProvider>
              <ImageQueueProvider>
                <ContainerImageQueueProvider>
                  <NotificationsProvider>
                    <PhoneToImageQueue />
                    <App />
                  </NotificationsProvider>
                </ContainerImageQueueProvider>
              </ImageQueueProvider>
            </ConfirmProvider>
          </MobileBridgeProvider>
        </AppProvider>
      </ToastProvider>
    </ErrorBoundary>
  </React.StrictMode>
);
