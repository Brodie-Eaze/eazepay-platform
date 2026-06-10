'use client';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useParams } from 'next/navigation';
import { PageHeader, PageBody, Card, CardBody, CardHeader, Button } from '@eazepay/ui/web';
import { BRANDS, type BrandCode } from '@eazepay/shared-types';
import { partners as MASTER_PARTNERS_ROSTER } from '../../../../lib/master-data';
import {
  listNotifications,
  markAllRead,
  markRead,
  unreadCount,
  type Notification,
} from '../../../../lib/notifications';

/**
 * Per-brand merchant Notifications inbox — ONE-WAY read surface.
 *
 * Every message/invoice pushed FROM EazePay (master) to this merchant
 * lands here (and lights the topbar bell). The merchant can OPEN and
 * READ each one; there is intentionally NO reply box — this is a
 * one-way delivery channel, not a back-channel. The master composes
 * messages from the Control Panel "Send a message" surface and invoices
 * from the Billing send dialog; both write to the same per-recipient
 * notification store the bell reads.
 *
 * Read surface: lib/notifications.ts (localStorage-backed demo store).
 * Production swaps the same list/read calls to GET/PATCH
 * /v1/notifications scoped to the signed-in merchant — this page's
 * read/mark-read shape stays unchanged. TODO(DB): swap the store.
 */

/**
 * Map a per-brand portal to its notification recipient key — the
 * partner merchantId. Replicated (not imported) from _shell.tsx so a
 * concurrent change to the shell can't break this page, and so the wall
 * between master and per-brand surfaces stays explicit. The demo signs
 * every brand portal in as the FIRST roster partner for that brand
 * (matches the Billing page). When real auth lands, swap this for the
 * merchantId resolved from the JWT.
 */
function notificationRecipientForBrand(brand: BrandCode): string {
  const brandName = BRANDS[brand]?.name.toLowerCase();
  const partner = MASTER_PARTNERS_ROSTER.find((p) => p.product.toLowerCase() === brandName);
  return partner?.id ?? `partner_${brand}`;
}

export default function MerchantNotificationsPage() {
  const params = useParams<{ brand: string }>();
  const brand = (params?.brand as BrandCode) ?? 'medpay';
  const brandConfig = BRANDS[brand];
  const recipient = useMemo(() => notificationRecipientForBrand(brand), [brand]);

  const [items, setItems] = useState<Notification[]>([]);
  const [unread, setUnread] = useState(0);
  const [openId, setOpenId] = useState<string | null>(null);

  // Pull from the store on mount, every 5s, and on cross-tab storage
  // events — same cadence as the topbar bell, so opening a message here
  // drops the bell's unread count in lock-step.
  const refresh = useCallback(() => {
    setItems(listNotifications(recipient, 200));
    setUnread(unreadCount(recipient));
  }, [recipient]);

  useEffect(() => {
    refresh();
    const interval = window.setInterval(refresh, 5000);
    const onStorage = (e: StorageEvent) => {
      if (e.key === 'eazepay_notifications_v1' || e.key === null) refresh();
    };
    window.addEventListener('storage', onStorage);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener('storage', onStorage);
    };
  }, [refresh]);

  // Open a row → expand it AND mark it read (persisted). Re-clicking an
  // open row collapses it without re-touching read state.
  const onToggle = useCallback(
    (n: Notification) => {
      if (openId === n.id) {
        setOpenId(null);
        return;
      }
      setOpenId(n.id);
      if (!n.readAt) {
        markRead(recipient, n.id);
        refresh();
      }
    },
    [openId, recipient, refresh],
  );

  const onMarkAllRead = useCallback(() => {
    markAllRead(recipient);
    refresh();
  }, [recipient, refresh]);

  return (
    <>
      <PageHeader
        breadcrumbs={[
          { label: brandConfig?.name ?? 'Brand', href: `/v/${brand}` },
          { label: 'Notifications' },
        ]}
        title="Notifications"
      />
      <PageBody>
        <Card>
          <CardHeader
            title="Inbox"
            action={
              <Button
                size="sm"
                variant="ghost"
                onClick={onMarkAllRead}
                disabled={unread === 0}
              >
                Mark all read
              </Button>
            }
          />
          <CardBody className="p-0">
            {items.length === 0 ? (
              <div className="px-5 py-12 text-center text-fg-muted text-[13px]">
                No messages yet. Invoices and updates from EazePay will appear here.
              </div>
            ) : (
              <ul className="divide-y divide-border">
                {items.map((n) => (
                  <NotificationRow
                    key={n.id}
                    item={n}
                    open={openId === n.id}
                    onToggle={() => onToggle(n)}
                  />
                ))}
              </ul>
            )}
          </CardBody>
        </Card>
      </PageBody>
    </>
  );
}

function NotificationRow({
  item,
  open,
  onToggle,
}: {
  item: Notification;
  open: boolean;
  onToggle: () => void;
}) {
  const unread = !item.readAt;
  return (
    <li>
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className="w-full text-left px-5 py-3.5 hover:bg-bg-muted/40 transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus"
      >
        <div className="flex items-start gap-3">
          <div className="flex-1 min-w-0">
            <p
              className={
                'text-[13px] truncate ' +
                (unread ? 'font-semibold text-fg' : 'font-medium text-fg-secondary')
              }
            >
              {item.title}
            </p>
            {!open && (
              <p className="mt-0.5 text-[12px] text-fg-secondary leading-snug truncate">
                {item.body}
              </p>
            )}
          </div>
          <span className="shrink-0 text-[11px] text-fg-muted tabular-nums">
            {formatTimestamp(item.createdAt)}
          </span>
        </div>
        {open && (
          <p className="mt-2 text-[13px] text-fg-secondary leading-relaxed whitespace-pre-wrap">
            {item.body}
          </p>
        )}
      </button>
    </li>
  );
}

/** Absolute local timestamp — tabular so the column aligns. Demo renders
 *  in the operator's TZ; production renders in the merchant's. */
function formatTimestamp(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}
