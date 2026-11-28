import React, { useState, useEffect } from 'react';

/**
 * Main application layout
 * Provides clean responsive scaffolding for page views and
 * surfaces real-time network connectivity alerts for Cloud Firestore.
 */
export default function MainLayout({ children }) {
  const [isOnline, setIsOnline] = useState(
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );

  useEffect(() => {
    const handleOnline = () => setIsOnline(true);
    const handleOffline = () => setIsOnline(false);

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  return (
    <div className="app-container">
      {!isOnline && (
        <div
          role="alert"
          style={{
            background: '#dc2626',
            color: '#ffffff',
            padding: '0.65rem 1rem',
            textAlign: 'center',
            fontSize: '0.85rem',
            fontWeight: 600,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: '0.5rem',
            position: 'sticky',
            top: 0,
            zIndex: 9999,
            boxShadow: '0 2px 10px rgba(0,0,0,0.35)',
          }}
        >
          <span>⚠️</span>
          <span>
            No Internet Connection — ShopFlow uses Firebase Cloud Firestore and requires an active internet connection to process sales and updates.
          </span>
        </div>
      )}
      <main className="main-content">
        {children}
      </main>
    </div>
  );
}
