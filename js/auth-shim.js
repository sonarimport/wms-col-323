// Capa de compatibilidad: Firebase Auth + Firestore ↔ API antigua "claude.use('db'|'user'|'downloads')"
//
// Objetivo: que js/legacy-app.js (el script original de la app, migrado casi sin cambios)
// siga funcionando sin tocar sus más de 90 llamados a db.doc(...)/db.collection(...), ni sus
// llamados a user.id()/user.isOwner()/user.can()/user.profiles(), ni sus descargas de Excel/PDF
// con claude.use("downloads"). Este archivo define un `window.claude.use(...)` que entrega
// objetos con la MISMA forma que la plataforma de artifacts de Claude, pero respaldados por
// Firebase de verdad.
//
// También se encarga de: la pantalla de login (correo + contraseña), la pantalla de "sin rol
// asignado", y de no mostrar nada de la app (#app-root) hasta que Firebase confirme sesión Y
// se haya leído el rol del usuario en config/roles.
import { auth, firestore } from "./firebase-config.js";
import {
  onAuthStateChanged,
  signInWithEmailAndPassword,
  sendPasswordResetEmail,
  signOut
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import {
  doc,
  collection,
  getDoc,
  getDocs,
  setDoc,
  deleteDoc,
  addDoc,
  onSnapshot,
  query,
  orderBy,
  limit,
  where,
  runTransaction
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";

var $ = function (id) { return document.getElementById(id); };

// ---------------------------------------------------------------------------
// Firestore no admite arrays anidados (un array cuyo elemento directo es otro
// array), pero la app original guarda así el layout de ubicaciones
// (config/layout → { loc: [[codigo,seccion,columna,nivel,m3,bloqueado,alerta], ...] }).
// Para no tocar esa lógica, codificamos/decodificamos de forma transparente:
// un array anidado se envuelve como {__arr:[...]} (que sí es válido en Firestore)
// al escribir, y se desenvuelve al leer. Esto es genérico: cubre config/layout y
// cualquier otro campo con la misma forma, presente o futuro.
function encodeForFirestore(value) {
  if (value === undefined) return null;
  if (Array.isArray(value)) {
    return value.map(function (el) {
      if (Array.isArray(el)) return { __arr: el.map(encodeForFirestore) };
      return encodeForFirestore(el);
    });
  }
  if (value && typeof value === "object" && !(value instanceof Date)) {
    var out = {};
    Object.keys(value).forEach(function (k) {
      if (value[k] === undefined) return; // Firestore rechaza "undefined": se omite el campo
      out[k] = encodeForFirestore(value[k]);
    });
    return out;
  }
  return value;
}
function decodeFromFirestore(value) {
  if (Array.isArray(value)) {
    return value.map(function (el) {
      if (el && typeof el === "object" && !Array.isArray(el) && Array.isArray(el.__arr) && Object.keys(el).length === 1) {
        return el.__arr.map(decodeFromFirestore);
      }
      return decodeFromFirestore(el);
    });
  }
  if (value && typeof value === "object" && !(value instanceof Date)) {
    var out = {};
    Object.keys(value).forEach(function (k) { out[k] = decodeFromFirestore(value[k]); });
    return out;
  }
  return value;
}

// ---------------------------------------------------------------------------
// Envoltorios con la misma forma que la vieja capacidad "db": OJO, "exists" es
// una PROPIEDAD booleana (como en la plataforma anterior y en Firestore v8),
// no un método como en el SDK modular v9/v10 (snap.exists()). El código
// original usa "s.exists" en todas partes, así que lo adaptamos aquí.
function wrapDocSnap(snap) {
  return {
    id: snap.id,
    exists: snap.exists(),
    data: function () { return decodeFromFirestore(snap.data()); }
  };
}
function wrapQuerySnap(qsnap) {
  return {
    docs: qsnap.docs.map(wrapDocSnap),
    empty: qsnap.empty,
    size: qsnap.size
  };
}
function wrapDocRef(ref) {
  return {
    id: ref.id,
    get: function () { return getDoc(ref).then(wrapDocSnap); },
    set: function (data) { return setDoc(ref, encodeForFirestore(data)); },
    delete: function () { return deleteDoc(ref); },
    onSnapshot: function (onNext, onError) {
      return onSnapshot(ref, function (s) { onNext(wrapDocSnap(s)); }, onError || function () {});
    }
  };
}
function buildQuery(collRef, constraints) {
  return constraints.length ? query.apply(null, [collRef].concat(constraints)) : collRef;
}
function wrapCollectionRef(collRef, constraints) {
  constraints = constraints || [];
  return {
    doc: function (id) { return wrapDocRef(id == null ? doc(collRef) : doc(collRef, id)); },
    add: function (data) {
      return addDoc(collRef, encodeForFirestore(data)).then(function (ref) { return { id: ref.id }; });
    },
    get: function () { return getDocs(buildQuery(collRef, constraints)).then(wrapQuerySnap); },
    onSnapshot: function (onNext, onError) {
      return onSnapshot(buildQuery(collRef, constraints), function (q) { onNext(wrapQuerySnap(q)); }, onError || function () {});
    },
    orderBy: function (field, dir) { return wrapCollectionRef(collRef, constraints.concat([orderBy(field, dir)])); },
    limit: function (n) { return wrapCollectionRef(collRef, constraints.concat([limit(n)])); },
    where: function (field, op, val) { return wrapCollectionRef(collRef, constraints.concat([where(field, op, val)])); }
  };
}
function makeDbShim() {
  return {
    doc: function (path) { return wrapDocRef(doc(firestore, path)); },
    collection: function (path) { return wrapCollectionRef(collection(firestore, path)); },
    // Lectura+escritura atómica para evitar que dos personas "ganen" el
    // mismo cambio en una carrera (ej.: dos pickers tomando el mismo pedido
    // a la vez). `updater(data, exists)` recibe el documento actual ya
    // decodificado (o null si no existe) y debe devolver el documento
    // COMPLETO a guardar, o false/null/undefined para abortar sin escribir
    // (ej.: alguien más ya lo tomó). Firestore reintenta la transacción
    // sola si hay conflicto de verdad; esta función solo expone eso con la
    // misma forma (encode/decode) que el resto de "db".
    transact: function (path, updater) {
      return runTransaction(firestore, function (tx) {
        var ref = doc(firestore, path);
        return tx.get(ref).then(function (snap) {
          var cur = snap.exists() ? decodeFromFirestore(snap.data()) : null;
          var next = updater(cur, snap.exists());
          if (next === false || next === undefined || next === null) return null;
          tx.set(ref, encodeForFirestore(next));
          return next;
        });
      });
    }
  };
}

// ---------------------------------------------------------------------------
// Envoltorio de "user": antes venía de claude.use("user") (plataforma de
// artifacts); ahora se arma a partir del usuario de Firebase Auth y de su rol
// en config/roles. isOwner() ahora refleja role === 'admin' (ver informe:
// sustitución documentada de user.isOwner() por el rol 'admin').
function makeUserShim(uid, role) {
  return {
    id: function () { return Promise.resolve(uid); },
    isOwner: function () { return Promise.resolve(role === "admin"); },
    // La vieja plataforma distinguía colaboradores "Editor" vs "Comentarista".
    // Aquí cualquier cuenta autenticada con rol asignado puede intentar escribir;
    // lo que puede o no escribir de verdad lo deciden las reglas de Firestore
    // según su rol (pick/sup/ga/gg/admin), no este indicador.
    can: function () { return Promise.resolve(true); },
    // Resuelve nombres para mostrar en bitácora/reportes a partir de la
    // colección "usuarios" (nueva; cada quien escribe su propio documento al
    // iniciar sesión). Si un uid no tiene documento (nunca inició sesión),
    // se devuelve nombre vacío y el código ya sabe mostrar un alterno.
    profiles: function (ids) {
      var out = {};
      var list = ids || [];
      return Promise.all(list.map(function (id) {
        return getDoc(doc(firestore, "usuarios", id)).then(function (snap) {
          var d = snap.exists() ? snap.data() : null;
          out[id] = { name: (d && (d.nombre || d.email)) || "" };
        }).catch(function () { out[id] = { name: "" }; });
      })).then(function () { return out; });
    }
  };
}

// ---------------------------------------------------------------------------
// Envoltorio de "downloads": antes la plataforma de artifacts ofrecía
// claude.use("downloads") con dl.save({filename,data}) para bajar el archivo
// generado (Excel, PDF, ZPL...). Aquí se hace con un Blob + <a download>.
function makeDownloadsShim() {
  return {
    save: function (opts) {
      var filename = (opts && opts.filename) || "descarga";
      var data = opts && opts.data;
      var blob = data instanceof Blob ? data : new Blob([data]);
      var url = URL.createObjectURL(blob);
      var a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
      return Promise.resolve();
    }
  };
}

// ---------------------------------------------------------------------------
// window.claude.use(...): legacy-app.js lo llama tal cual lo hacía con la
// plataforma de artifacts. "db" y "user" quedan pendientes hasta que el login
// Y la lectura del rol terminen correctamente (ver más abajo).
var dbShimInstance = null;
var userShimInstance = null;
var resolveReady;
var readyPromise = new Promise(function (resolve) { resolveReady = resolve; });

window.claude = {
  use: function (cap) {
    if (cap === "downloads") return Promise.resolve(makeDownloadsShim());
    if (cap === "db") return readyPromise.then(function () { return dbShimInstance; });
    if (cap === "user") return readyPromise.then(function () { return userShimInstance; });
    return Promise.reject(new Error("Capacidad no disponible: " + cap));
  }
};

// ---------------------------------------------------------------------------
// Pantallas: login / sin-rol-asignado / app. Solo una está visible a la vez.
var ROLE_LABELS = { admin: "Administrador", sup: "Supervisor", sup_mp: "Supervisor (solo materias primas)", ga: "Gerente administrativo", gg: "Gerente general", pick: "Picker" };

function showOnly(which) {
  var login = $("login-screen"), noRole = $("no-role-screen"), root = $("app-root");
  if (login) login.hidden = which !== "login";
  if (noRole) noRole.hidden = which !== "no-role";
  if (root) root.hidden = which !== "app";
}

function loginErrorMessage(e) {
  var code = (e && e.code) || "";
  if (code === "auth/invalid-email") return "Correo electrónico no válido.";
  if (code === "auth/user-disabled") return "Esta cuenta está deshabilitada. Contacta al administrador.";
  if (code === "auth/invalid-credential" || code === "auth/wrong-password" || code === "auth/user-not-found") {
    return "Correo o contraseña incorrectos.";
  }
  if (code === "auth/too-many-requests") return "Demasiados intentos. Espera unos minutos e intenta de nuevo.";
  if (code === "auth/network-request-failed") return "Sin conexión. Revisa tu internet e intenta de nuevo.";
  return "No se pudo iniciar sesión. Intenta de nuevo.";
}

var loginForm = $("loginForm");
if (loginForm) {
  loginForm.addEventListener("submit", function (e) {
    e.preventDefault();
    var email = ($("loginEmail") && $("loginEmail").value || "").trim();
    var pass = ($("loginPassword") && $("loginPassword").value) || "";
    var err = $("loginError"); if (err) err.textContent = "";
    var btn = $("loginSubmit"); if (btn) btn.disabled = true;
    signInWithEmailAndPassword(auth, email, pass).catch(function (e2) {
      if (err) err.textContent = loginErrorMessage(e2);
    }).finally(function () {
      if (btn) btn.disabled = false;
    });
  });
}

// Autoservicio de "olvidé mi contraseña": usa el correo ya escrito arriba y
// manda el enlace de restablecimiento propio de Firebase (pantalla y correo
// gestionados por Firebase, no por esta app). A propósito mostramos el MISMO
// mensaje exista o no una cuenta con ese correo, para no revelar qué correos
// están registrados; solo distinguimos un correo con formato inválido, que
// no filtra esa información.
var loginForgotBtn = $("loginForgot");
if (loginForgotBtn) {
  loginForgotBtn.addEventListener("click", function () {
    var email = ($("loginEmail") && $("loginEmail").value || "").trim();
    var err = $("loginError");
    if (!email) {
      if (err) { err.textContent = "Escribe tu correo arriba y vuelve a pulsar el enlace."; err.className = "bad hint"; }
      return;
    }
    loginForgotBtn.disabled = true;
    sendPasswordResetEmail(auth, email).then(function () {
      if (err) { err.textContent = "Si " + email + " tiene una cuenta, te enviamos un enlace para restablecer la contraseña. Revisa tu bandeja de entrada (y la de spam)."; err.className = "ok hint"; }
    }, function (e3) {
      if (e3 && e3.code === "auth/invalid-email") {
        if (err) { err.textContent = "Correo electrónico no válido."; err.className = "bad hint"; }
      } else {
        if (err) { err.textContent = "Si " + email + " tiene una cuenta, te enviamos un enlace para restablecer la contraseña. Revisa tu bandeja de entrada (y la de spam)."; err.className = "ok hint"; }
      }
    }).finally(function () {
      loginForgotBtn.disabled = false;
    });
  });
}

// Mostrar/ocultar la contraseña del login con el ícono de ojo clásico, para
// que cualquier usuario (no solo administrador) pueda verificar lo que
// escribió antes de enviarlo, u ocultarla de nuevo si lo prefiere.
var EYE_OPEN = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8Z"/><circle cx="12" cy="12" r="3"/></svg>';
var EYE_OFF = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.94 10.94 0 0 1 12 20c-7 0-11-8-11-8a21.64 21.64 0 0 1 5.06-6.06M9.9 4.24A10.94 10.94 0 0 1 12 4c7 0 11 8 11 8a21.64 21.64 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';
var loginPassInput = $("loginPassword");
var loginPassToggle = $("loginPassToggle");
if (loginPassInput && loginPassToggle) {
  loginPassToggle.innerHTML = EYE_OPEN;
  loginPassToggle.addEventListener("click", function () {
    var show = loginPassInput.type === "password";
    loginPassInput.type = show ? "text" : "password";
    loginPassToggle.innerHTML = show ? EYE_OFF : EYE_OPEN;
    var label = show ? "Ocultar contraseña" : "Mostrar contraseña";
    loginPassToggle.setAttribute("aria-label", label);
    loginPassToggle.title = label;
    loginPassInput.focus();
  });
}

function doLogout() {
  // Recargamos la página tras cerrar sesión: legacy-app.js no está pensado
  // para "reiniciarse" en memoria (decenas de listeners en tiempo real y
  // variables globales); una recarga limpia es la forma segura de volver
  // a un estado consistente para el siguiente inicio de sesión.
  signOut(auth).finally(function () { location.reload(); });
}
if ($("logoutBtn")) $("logoutBtn").addEventListener("click", doLogout);
if ($("noRoleLogout")) $("noRoleLogout").addEventListener("click", doLogout);

var roleWatchUnsub = null;

onAuthStateChanged(auth, function (user) {
  if (roleWatchUnsub) { roleWatchUnsub(); roleWatchUnsub = null; }

  if (!user) {
    dbShimInstance = null;
    userShimInstance = null;
    showOnly("login");
    return;
  }

  (async function () {
    // Autorregistro de perfil (para que otros roles vean el nombre en
    // bitácora/reportes vía user.profiles()) y "presencia" temprana: así,
    // aunque esta cuenta todavía no tenga rol, el administrador puede verla
    // en Gestión → Usuarios y roles (que lista por ROLES ∪ presencia) y
    // asignarle un rol sin tener que adivinar su UID.
    try {
      await setDoc(doc(firestore, "usuarios", user.uid), {
        email: user.email || "",
        nombre: user.displayName || user.email || "",
        t: new Date().toISOString()
      });
    } catch (e) { /* no bloquea el ingreso si falla */ }
    try {
      await setDoc(doc(firestore, "presencia", user.uid), { t: Date.now(), tab: "(pendiente de rol)" });
    } catch (e) { /* idem */ }

    var rolesData = {};
    try {
      var snap = await getDoc(doc(firestore, "config", "roles"));
      rolesData = (snap.exists() && snap.data().u) || {};
    } catch (e) { /* si falla, se trata como sin rol */ }

    var role = rolesData[user.uid];

    if (!role) {
      var em = $("noRoleEmail"); if (em) em.textContent = user.email || "";
      showOnly("no-role");
      // Si el administrador asigna un rol mientras esta pantalla está
      // abierta, recargamos solos para entrar a la app sin que la persona
      // tenga que hacer nada.
      roleWatchUnsub = onSnapshot(doc(firestore, "config", "roles"), function (s) {
        var u = (s.exists() && s.data().u) || {};
        if (u[user.uid]) location.reload();
      });
      return;
    }

    dbShimInstance = makeDbShim();
    userShimInstance = makeUserShim(user.uid, role);
    var who = $("whoami");
    if (who) who.textContent = (user.email || "") + " · " + (ROLE_LABELS[role] || role);
    showOnly("app");
    resolveReady();
  })();
});
