// SPDX-License-Identifier: MPL-2.0
// Appended to the pinned crate's ctap20.rs in the private build directory.
// Keep the original assertion user handle and credential id. The upstream
// high-level conversions omit these, and don't request resident credentials.
impl<T: Token, U: UiCallback> Ctap20Authenticator<'_, T, U> {
    pub async fn phone_assertion(&mut self, command: GetAssertionRequest) -> Result<Vec<u8>, WebauthnCError> {
        let bytes = command.cbor().map_err(|_| WebauthnCError::Cbor)?;
        self.token.transmit_raw(&bytes, self.ui_callback).await
    }

    pub async fn phone_registration(&mut self, command: MakeCredentialRequest) -> Result<Vec<u8>, WebauthnCError> {
        let bytes = command.cbor().map_err(|_| WebauthnCError::Cbor)?;
        self.token.transmit_raw(&bytes, self.ui_callback).await
    }
}
