import { useEffect, useState } from "react";
import { toast } from "react-toastify";
import { CloseRegisterModal } from "../components/CloseRegisterModal";
import { ConfirmDeleteModal } from "../components/ConfirmDeleteModal";
import { EditOrderModal } from "../components/EditOrderModal";
import { PaymentBreakdownModal } from "../components/PaymentBreakdownModal";
import { PaymentMethodChip } from "../components/PaymentMethodChip";
import { ProfitRateModal } from "../components/ProfitRateModal";
import { ReprintTicketModal } from "../components/ReprintTicketModal";
import { SelectClientModal } from "../components/SelectClientModal";
import { usePaymentMethodEditor } from "../hooks/usePaymentMethodEditor";
import { useReprintOrder } from "../hooks/useReprintOrder";
import {
  addAdminExpense,
  closeRegister,
  deleteAdminExpense,
  getRegisterState,
  listAdminExpenses,
  listCurrentPeriodOrders,
  openRegister,
  updateOrder,
  getCourierCashSummary
} from "../joker.api";
import { printCashRegisterCloseTicket } from "../services/joker.print";
import { isPersistedComboComponentLine, JOKER_PAYMENT_METHOD_LABELS } from "../joker.types";
import type {
  JokerCourierCashSummary,
  JokerAdminExpense,
  JokerClient,
  JokerCourier,
  JokerOrderRecord,
  JokerPaymentMethod,
  JokerProduct,
  JokerRegisterState
} from "../joker.types";
import {
  MOVEMENTS_PREVIEW_COUNT,
  PAYMENT_METHODS,
  PROFIT_RATE_STORAGE_KEY,
  buildPaymentTotals,
  buildRanking,
  formatDateTime,
  formatPrice,
  getDisplayCustomerName,
  getStoredProfitRatePercent
} from "./panelHelpers";

// Un pedido es "de mostrador" (chip 🏪, y lo que hace que aparezca tambien
// en el Panel del rol Usuario) por dos caminos, sin importar quien lo haya
// cargado -- ver JokerOrdersService#listCurrentPeriodOrdersForUser en el
// backend, que usa exactamente el mismo criterio:
// 1) Nacio del lado Usuario (origin_role = 'usuario') y ya fue aceptado.
// 2) Lo cargo el Administrador y lo marco "Mostrador" a mano (nombre con
//    "MOSTRADOR", ver handleAssignCounter).
// En los dos casos, si tiene un repartidor asignado deja de contar como
// mostrador -- por eso el chequeo de courierId manda por encima de todo.
function isCounterOrder(order: JokerOrderRecord) {
  if (order.courierId) return false;
  return order.originRole === "usuario" || Boolean(order.customerName?.trim().toUpperCase().includes("MOSTRADOR"));
}

type PanelScreenProps = {
  products: JokerProduct[];
  couriers: JokerCourier[];
  clients: JokerClient[];
  onAccountEntryRegistered: () => void;
  onGoToDelivery: () => void;
};

export function PanelScreen({ products, couriers, clients, onAccountEntryRegistered, onGoToDelivery }: PanelScreenProps) {
  const [orders, setOrders] = useState<JokerOrderRecord[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [expandedOrderId, setExpandedOrderId] = useState<number | null>(null);
  const [showAllMovements, setShowAllMovements] = useState(false);
  const [isClosingRegister, setIsClosingRegister] = useState(false);
  const [profitRatePercent, setProfitRatePercent] = useState(getStoredProfitRatePercent);
  const [isEditingProfitRate, setIsEditingProfitRate] = useState(false);
  const [registerState, setRegisterState] = useState<JokerRegisterState | null>(null);
  const [confirmRegisterAction, setConfirmRegisterAction] = useState<"close" | "open" | null>(null);
  const [editingOrder, setEditingOrder] = useState<JokerOrderRecord | null>(null);
  const [isSavingOrder, setIsSavingOrder] = useState(false);
  const [breakdownMethod, setBreakdownMethod] = useState<JokerPaymentMethod | null>(null);
  const [assigningCourierOrderId, setAssigningCourierOrderId] = useState<number | null>(null);
  const [isSavingCourier, setIsSavingCourier] = useState(false);
  const [blockedCloseCourierNames, setBlockedCloseCourierNames] = useState<string[] | null>(null);
  const {
    editingPaymentOrderId,
    setEditingPaymentOrderId,
    isSavingPayment,
    cuentaPickerOrder,
    setCuentaPickerOrder,
    changePaymentMethod,
    confirmCuenta
  } = usePaymentMethodEditor(setOrders, onAccountEntryRegistered);
  const { reprintOrder, setReprintOrder, isReprinting, confirmReprint } = useReprintOrder();
  const [pendingDeleteOrder, setPendingDeleteOrder] = useState<JokerOrderRecord | null>(null);
  const [isDeletingOrder, setIsDeletingOrder] = useState(false);
  const [adminExpenses, setAdminExpenses] = useState<JokerAdminExpense[]>([]);
  const [expenseDescriptionInput, setExpenseDescriptionInput] = useState("");
  const [expenseAmountInput, setExpenseAmountInput] = useState("");
  const [isSavingExpense, setIsSavingExpense] = useState(false);
  const [deletingExpenseId, setDeletingExpenseId] = useState<number | null>(null);

  function handleSaveProfitRate(percent: number) {
    setProfitRatePercent(percent);
    window.localStorage.setItem(PROFIT_RATE_STORAGE_KEY, String(percent));
  }

  // Se refresca solo cada 1s (en silencio, sin tapar la pantalla con el
  // spinner) para que si otro dispositivo carga un pedido, cierra/abre la
  // caja, o designa un pedido como mostrador/delivery, se vea reflejado
  // aca practicamente al toque, sin tener que salir y volver a entrar a
  // la pestana. La propia pantalla ya se actualiza al instante con sus
  // propias acciones (ver setOrders despues de cada accion mas abajo);
  // este intervalo es solo para lo que cambia desde OTRO dispositivo.
  useEffect(() => {
    void loadOrders();
    void loadRegisterState();
    void loadAdminExpenses();

    const intervalId = window.setInterval(() => {
      void loadOrders(true);
      void loadRegisterState();
      void loadAdminExpenses();
    }, 1000);

    return () => window.clearInterval(intervalId);
  }, []);

  // Pagos del mostrador (03/12/2026): solo para ver, en otro color. Son los
  // "gasto" de la caja de Mostrador que carga el usuario desde su panel.
  // Cada 5 s y en pausa con la pantalla oculta (cuidar el consumo de Render).
  const mostradorCourierId = couriers.find((courier) => courier.isCounter)?.id ?? null;
  const [mostradorSummary, setMostradorSummary] = useState<JokerCourierCashSummary | null>(null);
  useEffect(() => {
    if (!mostradorCourierId) return;
    const courierId = mostradorCourierId;
    let cancelled = false;
    function loadMostrador() {
      if (document.hidden) return;
      getCourierCashSummary(courierId)
        .then((summary) => {
          if (!cancelled) setMostradorSummary(summary);
        })
        .catch(() => undefined);
    }
    loadMostrador();
    const intervalId = window.setInterval(loadMostrador, 5000);
    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
    };
  }, [mostradorCourierId]);
  const mostradorPayments = (mostradorSummary?.movements ?? []).filter((movement) => movement.type === "gasto");

  async function loadAdminExpenses() {
    try {
      const result = await listAdminExpenses();
      setAdminExpenses(result.items);
    } catch {
      // Igual que loadRegisterState -- un problema de red pasajero no tapa
      // el resto del panel con un cartel de error; el operario puede
      // reintentar recargando la pantalla.
    }
  }

  async function handleAddExpense() {
    const description = expenseDescriptionInput.trim();
    const amount = Number(expenseAmountInput);
    if (!description || !amount || amount <= 0) return;

    setIsSavingExpense(true);
    try {
      await addAdminExpense(description, amount);
      setExpenseDescriptionInput("");
      setExpenseAmountInput("");
      await loadAdminExpenses();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "No se pudo agregar el gasto.");
    } finally {
      setIsSavingExpense(false);
    }
  }

  async function handleDeleteExpense(expenseId: number) {
    setDeletingExpenseId(expenseId);
    try {
      await deleteAdminExpense(expenseId);
      await loadAdminExpenses();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "No se pudo eliminar el gasto.");
    } finally {
      setDeletingExpenseId(null);
    }
  }

  async function loadRegisterState() {
    try {
      const state = await getRegisterState();
      setRegisterState(state);
    } catch {
      // Si falla, el boton queda con la etiqueta por defecto (Cerrar caja);
      // el operario puede reintentar tocandolo de nuevo.
    }
  }

  // Antes de siquiera preguntar si imprimir o no, se chequea el bloqueo de
  // repartidores -- no tiene sentido ofrecer "cerrar caja" si total va a
  // terminar bloqueado.
  function handleRequestCloseRegister() {
    const activeCouriers = couriers.filter((courier) => courier.status === "activo");
    if (activeCouriers.length) {
      setBlockedCloseCourierNames(activeCouriers.map((courier) => courier.name));
      return;
    }

    setConfirmRegisterAction("close");
  }

  // shouldPrint = false: cierra la caja y marca de nuevo la numeracion de
  // pedidos, pero sin sacar el ticket de resumen -- antes se imprimia
  // siempre, sin poder evitarlo.
  async function handleConfirmCloseRegister(shouldPrint: boolean) {
    const adminExpensesForClose = adminExpenses.map((expense) => ({ description: expense.description, amount: expense.amount }));

    setIsClosingRegister(true);
    try {
      if (shouldPrint) {
        await printCashRegisterCloseTicket({
          paymentTotals,
          totalVendido,
          ganancia,
          ranking,
          mostradorTotal,
          adminExpenses: adminExpensesForClose
        });
      }
      const state = await closeRegister({
        totalVendido,
        ganancia,
        paymentTotals,
        ranking,
        mostradorTotal,
        adminExpenses: adminExpensesForClose,
        adminExpensesTotal
      });
      setRegisterState(state);
      await loadOrders();
      toast.success("Caja cerrada.");
      setConfirmRegisterAction(null);
    } catch (closeError) {
      toast.error(closeError instanceof Error ? closeError.message : "No se pudo cerrar la caja.");
    } finally {
      setIsClosingRegister(false);
    }
  }

  async function handleConfirmOpenRegister() {
    setIsClosingRegister(true);
    try {
      const state = await openRegister();
      setRegisterState(state);
      await loadOrders();
      toast.success("Caja abierta.");
      setConfirmRegisterAction(null);
    } catch (openError) {
      toast.error(openError instanceof Error ? openError.message : "No se pudo abrir la caja.");
    } finally {
      setIsClosingRegister(false);
    }
  }

  async function handleSaveOrderEdit(items: JokerOrderRecord["items"], orderDate: string) {
    if (!editingOrder) return;

    setIsSavingOrder(true);
    try {
      // PanelScreen solo se renderiza para role === "administrador" (ver
      // JokerHomePage), asi que quien edita desde aca siempre es Admin.
      await updateOrder(editingOrder.id, items, orderDate, undefined, undefined, undefined, undefined, undefined, undefined, "administrador");
      toast.success(items.length ? "Pedido actualizado." : "Pedido cancelado.");
      setEditingOrder(null);
      await loadOrders();
      // Si el pedido era "a cuenta", el backend ya resincronizo el
      // movimiento de cuenta corriente; esto solo refresca la pantalla de
      // Cuenta corriente (que tiene su propio estado) para que se vea.
      onAccountEntryRegistered();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "No se pudo guardar el pedido.");
    } finally {
      setIsSavingOrder(false);
    }
  }

  // Asigna (o cambia) el repartidor de un pedido ya cargado con un solo
  // click sobre el globito del repartidor -- sin paso intermedio de
  // "Guardar". Se manda el mismo array de items sin tocar, el backend
  // solo recalcula el total con lo que ya tenia (no cambia nada del
  // pedido salvo el repartidor).
  async function handleAssignCourier(order: JokerOrderRecord, courierId: number) {
    // Si el pedido venia marcado "Mostrador" (nombre con el sufijo), le
    // sacamos esa marca -- ya no hace falta para que deje de contar como
    // mostrador (courierId manda por encima de todo, ver isCounterOrder),
    // pero si la dejamos puesta el nombre queda con un "MOSTRADOR" colgado
    // que no tiene sentido en un pedido con delivery asignado.
    const trimmedName = order.customerName?.trim() || "";
    const nextCustomerName = trimmedName.replace(/\s*MOSTRADOR\s*$/i, "").trim();

    setIsSavingCourier(true);
    try {
      const response = await updateOrder(
        order.id,
        order.items,
        order.orderDate ?? undefined,
        courierId,
        undefined,
        undefined,
        undefined,
        nextCustomerName
      );
      setOrders((current) => current.map((item) => (item.id === order.id ? response.item : item)));
      setAssigningCourierOrderId(null);
      toast.success("Delivery asignado.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "No se pudo asignar el delivery.");
    } finally {
      setIsSavingCourier(false);
    }
  }

  // Marca un pedido como "Mostrador" (se retira en el local, no sale a
  // reparto) en vez de asignarle un repartidor. Reusa el mismo mecanismo
  // que ya usan los pedidos de mostrador del rol Usuario (nombre marcado
  // "... MOSTRADOR", ver OrdersScreen#submitPendingOrder): asi el ticket, el
  // chip 🏪 y el resto de la app lo reconocen igual sin tener que agregar un
  // campo nuevo. Si el pedido ya tenia un repartidor asignado (se esta
  // pasando de delivery a mostrador), hay que sacarselo -- si no, el chip
  // 🛵 sigue ganando (ver isCounterOrder) y queda como si no hubiera
  // cambiado nada.
  async function handleAssignCounter(order: JokerOrderRecord) {
    const trimmedName = order.customerName?.trim() || "";
    if (isCounterOrder(order)) {
      setAssigningCourierOrderId(null);
      return;
    }

    // Si ya es "mostrador" por venir del rol Usuario, no hace falta
    // pisarle el nombre con el sufijo -- ya cuenta igual (ver
    // isCounterOrder). El sufijo solo hace falta para que un pedido del
    // Administrador quede marcado.
    const nextCustomerName =
      order.originRole === "usuario" ? order.customerName ?? undefined : trimmedName.toUpperCase().includes("MOSTRADOR") ? trimmedName : trimmedName ? `${trimmedName} MOSTRADOR` : "MOSTRADOR";

    setIsSavingCourier(true);
    try {
      const response = await updateOrder(
        order.id,
        order.items,
        order.orderDate ?? undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        nextCustomerName,
        true
      );
      setOrders((current) => current.map((item) => (item.id === order.id ? response.item : item)));
      setAssigningCourierOrderId(null);
      toast.success("Pedido marcado como mostrador.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "No se pudo marcar como mostrador.");
    } finally {
      setIsSavingCourier(false);
    }
  }

  // Corregir metodo de pago (changePaymentMethod/confirmCuenta) vive en
  // usePaymentMethodEditor, compartido con UserPanelScreen.

  // Elimina el pedido directo desde el panel (sin pasar por Editar pedido
  // sacando linea por linea): mismo mecanismo que "cancelar" con el
  // pedido vacio -- queda marcado "Eliminado", el stock descontado se
  // devuelve y, si era "a cuenta", el movimiento se borra.
  async function handleConfirmDeleteOrder() {
    if (!pendingDeleteOrder) return;
    setIsDeletingOrder(true);
    try {
      await updateOrder(pendingDeleteOrder.id, [], pendingDeleteOrder.orderDate ?? undefined);
      toast.success("Pedido eliminado.");
      setPendingDeleteOrder(null);
      await loadOrders();
      onAccountEntryRegistered();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "No se pudo eliminar el pedido.");
    } finally {
      setIsDeletingOrder(false);
    }
  }

  // silent = true en las actualizaciones automaticas de fondo: no muestra
  // el spinner de pantalla completa ni un cartel de error por un problema
  // de red pasajero, solo actualiza los datos si la llamada sale bien.
  async function loadOrders(silent = false) {
    if (!silent) {
      setIsLoading(true);
      setLoadError(null);
    }
    try {
      const result = await listCurrentPeriodOrders();
      setOrders(result.items);
    } catch (fetchError) {
      if (!silent) {
        setLoadError(fetchError instanceof Error ? fetchError.message : "No se pudo cargar el panel.");
      }
    } finally {
      if (!silent) {
        setIsLoading(false);
      }
    }
  }

  // "Movimientos" muestra TODOS los pedidos del periodo (los propios y los
  // que vinieron del Usuario, para poder verlos y designarles delivery/
  // mostrador) -- y desde que la caja madre (general) pasa a incluir
  // tambien las ventas de mostrador (a pedido del cliente: "por mas que
  // venda el usuario, la caja madre se mueva tambien"), el resumen
  // (vendido, ganancia, tipo de pagos, ranking, cantidad de pedidos)
  // ahora es sobre TODOS los pedidos del periodo, sin excluir mostrador.
  // mostradorTotal se calcula aparte solo para poder desglosarlo en el
  // ticket de cierre ("Administrador $X / Mostrador $Y"), no para restarlo
  // de nada -- ver handleConfirmCloseRegister.
  const totalVendido = orders.reduce((sum, order) => sum + order.total, 0);
  const mostradorTotal = orders.filter((order) => isCounterOrder(order)).reduce((sum, order) => sum + order.total, 0);
  const ganancia = totalVendido * (profitRatePercent / 100);
  const ranking = buildRanking(orders);
  const paymentTotals = buildPaymentTotals(orders);
  const adminExpensesTotal = adminExpenses.reduce((sum, expense) => sum + expense.amount, 0);
  const visibleOrders = showAllMovements ? orders : orders.slice(0, MOVEMENTS_PREVIEW_COUNT);
  const hasHiddenMovements = orders.length > MOVEMENTS_PREVIEW_COUNT;

  if (isLoading) {
    return <p className="joker-empty-state">Cargando panel...</p>;
  }

  if (loadError) {
    return (
      <div className="joker-panel">
        <p className="joker-order-item__excluded">No se pudo cargar el panel: {loadError}</p>
        <button type="button" className="joker-button joker-button--ghost joker-button--auto" onClick={() => loadOrders()}>
          Reintentar
        </button>
      </div>
    );
  }

  return (
    <>
      <section className="joker-panel">
        <div className="joker-panel__heading joker-panel__heading--row">
          <div>
            <p className="joker-eyebrow">Hoy</p>
            <h2>Resumen del dia</h2>
          </div>
          <div className="joker-panel__heading-actions">
            <button
              type="button"
              className={`joker-button joker-button--auto ${registerState?.isOpen === false ? "joker-button--primary" : "joker-button--ghost"}`}
              onClick={() =>
                registerState?.isOpen === false ? setConfirmRegisterAction("open") : handleRequestCloseRegister()
              }
              disabled={isClosingRegister}
            >
              {registerState?.isOpen === false ? "Abrir caja" : "Cerrar caja"}
            </button>
          </div>
        </div>

        <div className="joker-stat-grid">
          <div className="joker-stat-tile">
            <span className="joker-stat-tile__label">Vendido</span>
            <strong className="joker-stat-tile__value joker-amount-plus">+{formatPrice(totalVendido)}</strong>
          </div>
          <button
            type="button"
            className="joker-stat-tile joker-stat-tile--clickable"
            onClick={() => setIsEditingProfitRate(true)}
          >
            <span className="joker-stat-tile__label">Ganancia ({profitRatePercent}%)</span>
            <strong className="joker-stat-tile__value joker-amount-plus">+{formatPrice(ganancia)}</strong>
          </button>
          <div className="joker-stat-tile">
            <span className="joker-stat-tile__label">Pedidos</span>
            <strong className="joker-stat-tile__value">{orders.length}</strong>
          </div>
        </div>
      </section>

      <section className="joker-panel">
        <div className="joker-panel__heading">
          <p className="joker-eyebrow">Hoy</p>
          <h2>Tipo de pagos</h2>
        </div>

        <div className="joker-stat-grid">
          {PAYMENT_METHODS.map((method) => {
            const isTrackable = method === "cuenta" || method === "transferencia";
            const content = (
              <>
                <span className="joker-stat-tile__label">{JOKER_PAYMENT_METHOD_LABELS[method]}</span>
                <strong className="joker-stat-tile__value joker-amount-plus">+{formatPrice(paymentTotals[method])}</strong>
              </>
            );

            return isTrackable ? (
              <button
                key={method}
                type="button"
                className={`joker-stat-tile joker-stat-tile--${method} joker-stat-tile--clickable`}
                onClick={() => setBreakdownMethod(method)}
              >
                {content}
              </button>
            ) : (
              <div key={method} className={`joker-stat-tile joker-stat-tile--${method}`}>
                {content}
              </div>
            );
          })}
        </div>
      </section>

      <section className="joker-panel">
        <div className="joker-panel__heading joker-panel__heading--row">
          <p className="joker-eyebrow">Movimientos</p>
          {hasHiddenMovements ? (
            <button
              type="button"
              className="joker-mini-button"
              onClick={() => setShowAllMovements((current) => !current)}
            >
              {showAllMovements ? "Ver menos" : "Ver todos"}
            </button>
          ) : null}
        </div>

        {orders.length ? (
          <ul className="joker-order-list">
            {visibleOrders.map((order) => (
              <li key={order.id} className="joker-order-item joker-order-item--stacked">
                <div
                  role="button"
                  tabIndex={0}
                  className={`joker-order-item joker-order-item--flat joker-order-item--clickable joker-order-item--with-delete${!order.items.length ? " joker-order-item--cancelled" : ""}`}
                  onClick={() => setExpandedOrderId((current) => (current === order.id ? null : order.id))}
                  onDoubleClick={() => setEditingOrder(order)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      setExpandedOrderId((current) => (current === order.id ? null : order.id));
                    }
                  }}
                  title="Doble click para editar el pedido"
                >
                  <div className="joker-order-item__title-group">
                    <strong>
                      Pedido #{order.displayNumber}
                      {!order.items.length ? <span className="joker-cancelled-badge">Eliminado</span> : null}
                    </strong>
                    {order.items.length ? (
                      // Nombre o direccion, lo que tenga -- nombre gana si
                      // hay los dos. Asi se ve de un vistazo quien es el
                      // pedido sin tener que abrirlo, ademas del chip de
                      // delivery/mostrador que ya estaba.
                      (() => {
                        const displayName = getDisplayCustomerName(order);
                        const displayAddress = order.address?.trim();
                        const label = displayName || displayAddress;
                        return label ? <span className="joker-order-item__excluded">{label}</span> : null;
                      })()
                    ) : null}
                    {order.items.length ? (
                      order.courierId ? (
                        <span className="joker-delivery-chip joker-delivery-chip--assigned joker-delivery-chip--mini">
                          🛵 {couriers.find((courier) => courier.id === order.courierId)?.name ?? "Repartidor"}
                        </span>
                      ) : isCounterOrder(order) ? (
                        <span className="joker-delivery-chip joker-delivery-chip--counter joker-delivery-chip--mini">
                          🏪 Mostrador
                        </span>
                      ) : (
                        <span className="joker-order-item__excluded">Sin designar</span>
                      )
                    ) : null}
                  </div>

                  {order.items.length ? (
                    <button
                      type="button"
                      className="joker-order-item__delete-mid"
                      onClick={(event) => {
                        event.stopPropagation();
                        setPendingDeleteOrder(order);
                      }}
                    >
                      Eliminar pedido
                    </button>
                  ) : (
                    <span />
                  )}

                  <strong className="joker-amount-plus">+{formatPrice(order.total)}</strong>
                </div>

                {expandedOrderId === order.id ? (
                  <ul className="joker-order-detail-list">
                    <li className="joker-order-detail-list__meta">
                      <div className="joker-order-meta-row">
                        <div className="joker-order-meta-section">
                          <span className="joker-order-meta-chip">{formatDateTime(order.createdAt, order.orderDate)}</span>

                          <PaymentMethodChip
                            order={order}
                            isEditing={editingPaymentOrderId === order.id}
                            isSaving={isSavingPayment}
                            onStartEdit={() => setEditingPaymentOrderId(order.id)}
                            onSelectMethod={(method) => {
                              if (method === "cuenta") {
                                setCuentaPickerOrder(order);
                                return;
                              }
                              void changePaymentMethod(order, method);
                            }}
                            onCancel={() => setEditingPaymentOrderId(null)}
                          />
                        </div>

                        <div className="joker-order-meta-customer">
                          <span>
                            <strong>Nombre:</strong> {getDisplayCustomerName(order) || "-"}
                          </span>
                          <span>
                            <strong>Direccion:</strong> {order.address?.trim() || "-"}
                          </span>
                        </div>

                        <div className="joker-order-meta-section">
                          {assigningCourierOrderId === order.id ? (
                            <span className="joker-delivery-assign">
                              {/* Mostrador (isCounter) no es un repartidor real -- si
                                  apareciera aca, se podria "asignar" por error un
                                  pedido de delivery de verdad a esa tarjeta, y ese
                                  pedido quedaria sin sumar en ningun lado (ni en la
                                  caja de Mostrador, que filtra por otro criterio, ni
                                  en la de un repartidor real). El boton 🏪 Mostrador
                                  de mas abajo ya cubre ese caso. */}
                              {couriers
                                .filter((courier) => courier.status === "activo" && !courier.isCounter)
                                .map((courier) => (
                                  <button
                                    key={courier.id}
                                    type="button"
                                    className="joker-category-chip"
                                    disabled={isSavingCourier}
                                    onClick={() => void handleAssignCourier(order, courier.id)}
                                  >
                                    🛵 {courier.name}
                                  </button>
                                ))}
                              <button
                                type="button"
                                className="joker-category-chip joker-category-chip--counter"
                                disabled={isSavingCourier}
                                onClick={() => void handleAssignCounter(order)}
                              >
                                🏪 Mostrador
                              </button>
                              <button
                                type="button"
                                className="joker-mini-button"
                                disabled={isSavingCourier}
                                onClick={() => setAssigningCourierOrderId(null)}
                              >
                                Cancelar
                              </button>
                            </span>
                          ) : isCounterOrder(order) ? (
                            <span className="joker-delivery-chip joker-delivery-chip--counter">
                              🏪 Mostrador
                              <button
                                type="button"
                                className="joker-mini-button"
                                onClick={() => setAssigningCourierOrderId(order.id)}
                              >
                                Cambiar
                              </button>
                            </span>
                          ) : order.courierId ? (
                            <span className="joker-delivery-chip joker-delivery-chip--assigned">
                              🛵 {couriers.find((courier) => courier.id === order.courierId)?.name ?? "Repartidor"}
                              <button
                                type="button"
                                className="joker-mini-button"
                                onClick={() => setAssigningCourierOrderId(order.id)}
                              >
                                Cambiar
                              </button>
                            </span>
                          ) : (
                            <button
                              type="button"
                              className="joker-delivery-chip joker-delivery-chip--unassigned"
                              onClick={() => setAssigningCourierOrderId(order.id)}
                            >
                              🛵 Asignar delivery o mostrador
                            </button>
                          )}
                        </div>
                      </div>
                    </li>
                    {order.items.length ? (
                      order.items
                        .filter((item) => !isPersistedComboComponentLine(item))
                        .map((item, index) => (
                        <li key={`${order.id}-${index}`}>
                          <span className="joker-qty-badge">{item.quantity}</span>
                          <div>
                            <strong>{item.productName}</strong>
                            {item.detail ? <p className="joker-order-item__excluded">{item.detail}</p> : null}
                          </div>
                        </li>
                      ))
                    ) : (
                      <li>
                        <p className="joker-order-item__excluded">Pedido eliminado, sin efecto. No suma nada.</p>
                      </li>
                    )}
                    <li>
                      <button
                        type="button"
                        className="joker-button joker-button--ghost joker-button--auto"
                        onClick={() => setEditingOrder(order)}
                      >
                        Editar pedido
                      </button>
                      {order.items.length && order.displayNumber !== null ? (
                        <button
                          type="button"
                          className="joker-button joker-button--primary joker-button--auto"
                          onClick={() => setReprintOrder(order)}
                        >
                          Reimprimir
                        </button>
                      ) : null}
                    </li>
                  </ul>
                ) : null}
              </li>
            ))}
          </ul>
        ) : (
          <p className="joker-empty-state">Todavia no hay pedidos impresos hoy.</p>
        )}
      </section>

      <section className="joker-panel">
        <div className="joker-panel__heading">
          <p className="joker-eyebrow">Hoy</p>
          <h2>Gastos del administrador</h2>
        </div>

        <div className="joker-delivery-cash-form">
          <label className="joker-form-field">
            <span>Descripcion</span>
            <input
              type="text"
              value={expenseDescriptionInput}
              onChange={(event) => setExpenseDescriptionInput(event.target.value)}
              placeholder="Ej: Mozzarella"
            />
          </label>
          <label className="joker-form-field">
            <span>Monto</span>
            <input
              type="number"
              min="0"
              step="1"
              value={expenseAmountInput}
              onChange={(event) => setExpenseAmountInput(event.target.value)}
              placeholder="Ej: 500"
            />
          </label>
          <button
            type="button"
            className="joker-button joker-button--dark joker-button--auto"
            disabled={isSavingExpense || !expenseDescriptionInput.trim() || !expenseAmountInput}
            onClick={() => void handleAddExpense()}
          >
            {isSavingExpense ? "Agregando..." : "Agregar gasto"}
          </button>
        </div>

        {adminExpenses.length ? (
          <>
            <ul className="joker-order-list">
              {adminExpenses.map((expense) => (
                <li key={expense.id} className="joker-order-item joker-order-item--flat joker-order-item--with-delete">
                  <span>{expense.description}</span>
                  <button
                    type="button"
                    className="joker-order-item__delete-mid"
                    disabled={deletingExpenseId === expense.id}
                    onClick={() => void handleDeleteExpense(expense.id)}
                  >
                    Eliminar
                  </button>
                  <span className="joker-order-item__excluded">{formatPrice(expense.amount)}</span>
                </li>
              ))}
            </ul>
            <div className="joker-stat-grid">
              <div className="joker-stat-tile">
                <span className="joker-stat-tile__label">Total gastos</span>
                <strong className="joker-stat-tile__value">{formatPrice(adminExpensesTotal)}</strong>
              </div>
            </div>
          </>
        ) : (
          <p className="joker-empty-state">Todavia no cargaste gastos en este turno.</p>
        )}
      </section>

      <section className="joker-panel joker-panel--mostrador-pagos">
        <div className="joker-panel__heading">
          <p className="joker-eyebrow">Mostrador · solo lectura</p>
          <h2>Pagos del mostrador</h2>
        </div>
        <p className="joker-order-item__excluded">Lo que pagó el mostrador de su caja. Es distinto de tus gastos de arriba.</p>
        {mostradorPayments.length ? (
          <>
            <ul className="joker-order-list">
              {mostradorPayments.map((movement) => (
                <li key={movement.id} className="joker-order-item joker-order-item--flat">
                  <span>
                    🧾 {movement.description || "Pago"} · {formatDateTime(movement.createdAt)}
                  </span>
                  <span className="joker-order-item__excluded">{formatPrice(movement.amount)}</span>
                </li>
              ))}
            </ul>
            <div className="joker-stat-tile">
              <span className="joker-stat-tile__label">Total pagos del mostrador</span>
              <strong className="joker-stat-tile__value">{formatPrice(mostradorSummary?.expensesTotal ?? 0)}</strong>
            </div>
          </>
        ) : (
          <p className="joker-empty-state">El mostrador todavia no registró pagos en este turno.</p>
        )}
      </section>

      {breakdownMethod ? (
        <PaymentBreakdownModal method={breakdownMethod} orders={orders} onClose={() => setBreakdownMethod(null)} />
      ) : null}

      {editingOrder ? (
        <EditOrderModal
          order={editingOrder}
          products={products}
          clients={clients}
          isSaving={isSavingOrder}
          onClose={() => setEditingOrder(null)}
          onSave={handleSaveOrderEdit}
        />
      ) : null}

      {isEditingProfitRate ? (
        <ProfitRateModal
          currentPercent={profitRatePercent}
          onClose={() => setIsEditingProfitRate(false)}
          onSave={handleSaveProfitRate}
        />
      ) : null}

      {confirmRegisterAction === "close" ? (
        <CloseRegisterModal
          message="No se van a poder cargar mas pedidos hasta que la abras de nuevo. Elegi si queres sacar el ticket con el resumen o no."
          isSubmitting={isClosingRegister}
          onCancel={() => setConfirmRegisterAction(null)}
          onConfirm={handleConfirmCloseRegister}
        />
      ) : confirmRegisterAction === "open" ? (
        <ConfirmDeleteModal
          title="Abrir caja"
          message="Seguro que queres abrir la caja?"
          confirmLabel="Abrir caja"
          confirmLabelBusy="Abriendo..."
          variant="primary"
          isDeleting={isClosingRegister}
          onCancel={() => setConfirmRegisterAction(null)}
          onConfirm={handleConfirmOpenRegister}
        />
      ) : null}

      {pendingDeleteOrder ? (
        <ConfirmDeleteModal
          title="Eliminar pedido"
          message={`Seguro que queres eliminar el pedido #${pendingDeleteOrder.displayNumber}? El stock descontado se devuelve.`}
          confirmLabel="Eliminar pedido"
          confirmLabelBusy="Eliminando..."
          variant="danger"
          isDeleting={isDeletingOrder}
          onCancel={() => setPendingDeleteOrder(null)}
          onConfirm={handleConfirmDeleteOrder}
        />
      ) : null}

      {blockedCloseCourierNames ? (
        <ConfirmDeleteModal
          title="No se puede cerrar la caja"
          message={`Primero finaliza (liquida) a ${blockedCloseCourierNames.join(", ")} en Delivery.`}
          confirmLabel="Ir a Delivery"
          variant="primary"
          onCancel={() => setBlockedCloseCourierNames(null)}
          onConfirm={() => {
            setBlockedCloseCourierNames(null);
            onGoToDelivery();
          }}
        />
      ) : null}

      {cuentaPickerOrder ? (
        <SelectClientModal
          title="Pasar a cuenta corriente"
          hint={`Pedido #${cuentaPickerOrder.displayNumber} · ${formatPrice(cuentaPickerOrder.total)}`}
          clients={clients}
          isSubmitting={isSavingPayment}
          onClose={() => setCuentaPickerOrder(null)}
          onConfirm={(clientId) => void confirmCuenta(clientId)}
        />
      ) : null}

      {reprintOrder && reprintOrder.displayNumber !== null ? (
        <ReprintTicketModal
          orderNumber={reprintOrder.displayNumber}
          isPrinting={isReprinting}
          onSelect={(copies) => void confirmReprint(copies)}
          onClose={() => setReprintOrder(null)}
        />
      ) : null}
    </>
  );
}
