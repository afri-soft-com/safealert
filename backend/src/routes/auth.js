const { Router } = require("express");
const { body } = require("express-validator");
const { authenticate } = require("../middleware/auth");
const { authRequestLimiter, authVerifyLimiter } = require("../middleware/rateLimit");
const ctrl = require("../controllers/authController");
const afrisoft = require("../controllers/compteAfrisoftController");
const { receiveDeletion } = require("../controllers/afrisoftDeletionController");

const router = Router();

router.post(
  "/request-code",
  authRequestLimiter,
  [body("phone").isMobilePhone().withMessage("Numéro invalide")],
  ctrl.requestCode
);
router.post(
  "/verify-code",
  authVerifyLimiter,
  [body("phone").isMobilePhone(), body("code").isLength({ min: 6, max: 6 })],
  ctrl.verifyCode
);
router.post(
  "/google",
  authVerifyLimiter,
  [body("idToken").optional().isString(), body("id_token").optional().isString()],
  ctrl.googleLogin
);
router.post(
  "/apple",
  authVerifyLimiter,
  [
    body("identityToken").optional().isString(),
    body("identity_token").optional().isString(),
    body("fullName").optional().isString(),
    body("nom").optional().isString(),
  ],
  ctrl.appleLogin
);
router.get("/afrisoft/config", afrisoft.getConfig);
router.get("/afrisoft/retour", afrisoft.callback);
router.post("/afrisoft", authVerifyLimiter, afrisoft.login);
router.post("/afrisoft/suppression", receiveDeletion);
router.post(
  "/afrisoft/lier",
  authVerifyLimiter,
  (req, res, next) => (req.headers.authorization ? authenticate(req, res, next) : next()),
  afrisoft.link
);
router.post(
  "/link-phone",
  authenticate,
  authVerifyLimiter,
  [body("phone").isMobilePhone(), body("code").isLength({ min: 6, max: 6 })],
  ctrl.linkPhone
);
router.get("/profile", authenticate, ctrl.getProfile);
router.put("/profile", authenticate, ctrl.updateProfile);
router.put(
  "/position",
  authenticate,
  [body("lat").isFloat({ min: -90, max: 90 }), body("lng").isFloat({ min: -180, max: 180 })],
  ctrl.updatePosition
);
router.put("/fcm-token", authenticate, ctrl.updateFCMToken);
router.get("/devices", authenticate, ctrl.listDevices);
router.post("/sessions/revoke-all", authenticate, ctrl.revokeAllSessions);
router.delete("/devices/:deviceId", authenticate, ctrl.revokeDevice);
router.delete("/account", authenticate, ctrl.deleteAccount);

module.exports = router;
