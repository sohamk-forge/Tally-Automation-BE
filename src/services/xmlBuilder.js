import { escapeXml, tallyDate, tallyId, tdlText } from "../utils/xml.js";

  export const getCompaniesXML = () => {


    return `
  <ENVELOPE>

    <HEADER>

      <VERSION>1</VERSION>

      <TALLYREQUEST>Export</TALLYREQUEST>

      <TYPE>Collection</TYPE>

      <ID>CompanyCollection</ID>

    </HEADER>

    <BODY>

      <DESC>

        <STATICVARIABLES>

          <SVEXPORTFORMAT>
            $$SysName:XML
          </SVEXPORTFORMAT>

        </STATICVARIABLES>

        <TDL>

          <TDLMESSAGE>

            <COLLECTION NAME="CompanyCollection">

              <TYPE>Company</TYPE>

              <FETCH>
                NAME,
                BOOKSFROM,
                ENDINGAT
              </FETCH>

            </COLLECTION>

          </TDLMESSAGE>

        </TDL>

      </DESC>

    </BODY>

  </ENVELOPE>
  `;

  };

  /* =========================================
    LEDGER XML
  ========================================= */

  export const getLedgersXML = (company) => {

    return `
  <ENVELOPE>

    <HEADER>

      <VERSION>1</VERSION>

      <TALLYREQUEST>Export</TALLYREQUEST>

      <TYPE>Collection</TYPE>

      <ID>List of Ledgers</ID>

    </HEADER>

    <BODY>

      <DESC>

        <STATICVARIABLES>

          <SVCURRENTCOMPANY>
            ${escapeXml(company)}
          </SVCURRENTCOMPANY>

          <SVEXPORTFORMAT>
            $$SysName:XML
          </SVEXPORTFORMAT>

        </STATICVARIABLES>

        <TDL>

          <TDLMESSAGE>

            <COLLECTION NAME="List of Ledgers">

              <TYPE>Ledger</TYPE>

              <FETCH>NAME</FETCH>

            </COLLECTION>

          </TDLMESSAGE>

        </TDL>

      </DESC>

    </BODY>

  </ENVELOPE>
  `;

  };



  /* ==================================================
    FULL LEDGER DETAILS XML
  ================================================== */

export const getLedgerDetailsXML = (
  company,
  ledgerName
) => {

  return `
<ENVELOPE>

  <HEADER>

    <VERSION>1</VERSION>

    <TALLYREQUEST>Export</TALLYREQUEST>

    <TYPE>Object</TYPE>

    <SUBTYPE>Ledger</SUBTYPE>

    <ID TYPE="Name">${escapeXml(ledgerName)}</ID>

  </HEADER>

  <BODY>

    <DESC>

      <STATICVARIABLES>

        <SVCURRENTCOMPANY>
          ${escapeXml(company)}
        </SVCURRENTCOMPANY>

        <SVEXPORTFORMAT>
          $$SysName:XML
        </SVEXPORTFORMAT>

      </STATICVARIABLES>

      <FETCHLIST>

        <FETCH>NAME</FETCH>

     <FETCH>PARTYGSTIN</FETCH>

<FETCH>LEDGSTREGDETAILS.*</FETCH>

<FETCH>GUID</FETCH>

<FETCH>MASTERID</FETCH>

<FETCH>ALTERID</FETCH>

<FETCH>ISBILLWISEON</FETCH>

      </FETCHLIST>

    </DESC>

  </BODY>

</ENVELOPE>
`;

};


/* ==================================================
  OUTSTANDING BILLS (bill-wise)
  One ledger's bills when ledgerName is given, else every bill of a
  ledger that belongs to Sundry Debtors (sub-groups included). CLOSINGBALANCE is the pending
  amount. Names are passed RAW: this function XML-escapes them.
================================================== */

export const getOutstandingBillsXML = (company, ledgerName) => {
  const scope = ledgerName
    ? `<CHILDOF>${escapeXml(ledgerName)}</CHILDOF>`
    : `<FILTERS>BillDebtorFilter</FILTERS>`;
  const filter = ledgerName
    ? ""
    : `<SYSTEM TYPE="Formulae" NAME="BillDebtorFilter">$$IsLedOfGrp:$Parent:"Sundry Debtors"</SYSTEM>`;

  return `
<ENVELOPE>
  <HEADER>
    <VERSION>1</VERSION>
    <TALLYREQUEST>Export</TALLYREQUEST>
    <TYPE>Collection</TYPE>
    <ID>OutstandingBills</ID>
  </HEADER>
  <BODY>
    <DESC>
      <STATICVARIABLES>
        <SVCURRENTCOMPANY>${escapeXml(company)}</SVCURRENTCOMPANY>
        <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
      </STATICVARIABLES>
      <TDL>
        <TDLMESSAGE>
          <COLLECTION NAME="OutstandingBills" ISMODIFY="No">
            <TYPE>Bill</TYPE>
            ${scope}
            <FETCH>NAME, PARENT, BILLDATE, BILLDUE, OPENINGBALANCE, CLOSINGBALANCE</FETCH>
          </COLLECTION>
          ${filter}
        </TDLMESSAGE>
      </TDL>
    </DESC>
  </BODY>
</ENVELOPE>
`;
};

export const getGroupSummaryCRXML = (company) => {

  return `

<ENVELOPE>

  <HEADER>

    <VERSION>1</VERSION>

    <TALLYREQUEST>Export</TALLYREQUEST>

    <TYPE>Collection</TYPE>

    <ID>GroupSummaryCR</ID>

  </HEADER>

  <BODY>

    <DESC>

      <STATICVARIABLES>

        <SVCURRENTCOMPANY>${escapeXml(company)}</SVCURRENTCOMPANY>

        <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>

      </STATICVARIABLES>

      <TDL>

        <TDLMESSAGE>

        <SYSTEM TYPE="Formulae" NAME="CreditorFilter">
    $Parent = "Sundry Creditors"
</SYSTEM>

<COLLECTION NAME="GroupSummaryCR">

    <TYPE>Ledger</TYPE>

    <FILTERS>CreditorFilter</FILTERS>

    <FETCH>

              NAME,
              ALIAS,
              PARENT,

              MAILINGNAME,
              ADDRESS,

              COUNTRYNAME,
              STATENAME,
              STATE,
              LEDSTATENAME,
              LEDCOUNTRYNAME,

              PINCODE,

              PHONE,
              PHONENUMBER,
              LEDGERPHONE,

              MOBILE,
              MOBILENUMBER,
              LEDGERMOBILE,

              FAX,

              EMAIL,
              LEDGEREMAIL,

              CONTACTPERSON,
              CONTACTDETAILS.*,

              PARTYGSTIN,
              GSTREGISTRATIONTYPE,
              PARTYREGISTRATIONTYPE,

              GSTIN,
              PLACEOFSUPPLY,

              LEDGSTREGDETAILS.*,

              INCOMETAXNUMBER,

              BANKNAME,
              BANKACCOUNTNUMBER,
              BANKBRANCHNAME,
              BANKIFSCODE,

              CREDITPERIOD,
              CREDITLIMIT,

              OPENINGBALANCE,
              CLOSINGBALANCE,

              GUID,
              MASTERID,
              ALTERID

            </FETCH>

          </COLLECTION>

        </TDLMESSAGE>

      </TDL>

    </DESC>

  </BODY>

</ENVELOPE>

`;

};

  export const getGroupSummaryDRXML = (
    company
  ) => {

    return `
  <ENVELOPE>

    <HEADER>

      <VERSION>1</VERSION>

      <TALLYREQUEST>Export</TALLYREQUEST>

      <TYPE>Collection</TYPE>

      <ID>GroupSummaryDR</ID>

    </HEADER>

    <BODY>

      <DESC>

        <STATICVARIABLES>

          <SVCURRENTCOMPANY>
            ${escapeXml(company)}
          </SVCURRENTCOMPANY>

          <SVEXPORTFORMAT>
            $$SysName:XML
          </SVEXPORTFORMAT>

        </STATICVARIABLES>

        <TDL>

          <TDLMESSAGE>

            <COLLECTION NAME="GroupSummaryDR">

              <TYPE>Ledger</TYPE>

              <CHILDOF>
                Sundry Debtors
              </CHILDOF>

              <FETCH>

                NAME,

                ALIAS,

                PARENT,

                ADDRESS,

                MAILINGNAME,

                STATENAME,

                STATE,

                LEDSTATENAME,

                COUNTRYNAME,

                LEDCOUNTRYNAME,

                PINCODE,

                PHONE,

                LEDGERPHONE,

                MOBILE,

                LEDGERMOBILE,

                FAX,

                EMAIL,

                LEDGEREMAIL,

                CONTACTPERSON,

                PARTYGSTIN,

                GSTREGISTRATIONTYPE,

                INCOMETAXNUMBER,

                OPENINGBALANCE,

                CLOSINGBALANCE

              </FETCH>

            </COLLECTION>

          </TDLMESSAGE>

        </TDL>

      </DESC>

    </BODY>

  </ENVELOPE>
  `;

  };

  export const getGroupSummaryBankXML = (
    company
  ) => {

    return `
<ENVELOPE>
    <HEADER>
        <VERSION>1</VERSION>
        <TALLYREQUEST>Export</TALLYREQUEST>
        <TYPE>Collection</TYPE>
        <ID>GroupSummaryBank</ID>
    </HEADER>

    <BODY>
        <DESC>

            <STATICVARIABLES>
                <SVCURRENTCOMPANY>${escapeXml(company)}</SVCURRENTCOMPANY>
                <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
            </STATICVARIABLES>

            <TDL>
                <TDLMESSAGE>

                    <SYSTEM TYPE="Formulae" NAME="BankFilter">
                        $$IsBelongsTo:"Bank Accounts" OR $$IsBelongsTo:"Bank OD A/c" OR $$IsBelongsTo:"Bank OCC A/c" OR $$IsBelongsTo:"Cash-in-Hand"
                    </SYSTEM>

                    <COLLECTION NAME="GroupSummaryBank">

                        <TYPE>Ledger</TYPE>

                        <FILTERS>BankFilter</FILTERS>
<FETCH>

    NAME,
    PARENT,

    MAILINGNAME,
    ADDRESS,

    STATENAME,
    LEDSTATENAME,
    STATE,

    COUNTRYNAME,

    PINCODE,

    GSTIN,
    PARTYGSTIN,
    GSTREGISTRATIONTYPE,
    ISGSTAPPLICABLE,
    LEDGERGSTREGDETAILS.LIST,

    ACHOLDERNAME,
    BANKACNO,
    BANKACCOUNTNO,
    BANKACCOUNTNUMBER,
    ACNO,
    ACCOUNTNO,
    ACCOUNTNUMBER,
    BANKACNUMBER,
    BANKACCOUNT,

    IFSCODE,
    IFSCCODE,

    BANKNAME,
    BANKBRANCHNAME,
    BRANCHNAME,

    SWIFTCODE,

    BankAccHolderName,
    BankDetails,
    BankIBAN,

    PHONE,
    PHONENUMBER,
    LEDGERPHONE,

    MOBILE,
    MOBILENUMBER,
    LEDGERMOBILE,

    EMAIL,
    LEDGEREMAIL,

    CONTACTPERSON,
    CONTACTDETAILS.*,

    OPENINGBALANCE,
    CLOSINGBALANCE,

    ODLIMIT,

    GUID,
    MASTERID,
    ALTERID

</FETCH>

                    </COLLECTION>

                </TDLMESSAGE>
            </TDL>

        </DESC>
    </BODY>
</ENVELOPE>
  `;

  };

  export function getLedgerVouchersXML(
    company,
    fromDate,
    toDate
  ) {

    return `

  <ENVELOPE>

      <HEADER>

          <VERSION>1</VERSION>

          <TALLYREQUEST>
              Export
          </TALLYREQUEST>

          <TYPE>
              Collection
          </TYPE>

          <ID>
              LedgerVouchers
          </ID>

      </HEADER>

      <BODY>

          <DESC>

              <STATICVARIABLES>

                  <SVCURRENTCOMPANY>
                      ${escapeXml(company)}
                  </SVCURRENTCOMPANY>

                  <SVEXPORTFORMAT>
                      $$SysName:XML
                  </SVEXPORTFORMAT>

                  <SVFROMDATE TYPE="Date">
                      ${tallyDate(fromDate)}
                  </SVFROMDATE>

                  <SVTODATE TYPE="Date">
                      ${tallyDate(toDate)}
                  </SVTODATE>

              </STATICVARIABLES>

              <TDL>

                  <TDLMESSAGE>

                      <COLLECTION
                          NAME="LedgerVouchers"
                          ISMODIFY="No"
                      >

                          <TYPE>
                              Voucher
                          </TYPE>

                          <FETCH>

                              DATE,

                              VOUCHERTYPENAME,

                              VOUCHERNUMBER,

                              PARTYLEDGERNAME,

                              NARRATION,

                              REFERENCE,

                              REFERENCEDATE,

                              PARTYGSTIN,

                              PLACEOFSUPPLY,

                              ISCANCELLED,

                              ISOPTIONAL,

                              ALLLEDGERENTRIES.LIST,

                              ALLLEDGERENTRIES.BILLALLOCATIONS.LIST

                          </FETCH>

                      </COLLECTION>

                  </TDLMESSAGE>

              </TDL>

          </DESC>

          <DATA>
          </DATA>

      </BODY>

  </ENVELOPE>

  `;

  }
 export function getParentGroupsXML(
  company
) {

  return `

<ENVELOPE>

  <HEADER>

    <VERSION>1</VERSION>

    <TALLYREQUEST>
      Export
    </TALLYREQUEST>

    <TYPE>
      Collection
    </TYPE>

    <ID>
      Group Collection
    </ID>

  </HEADER>

  <BODY>

    <DESC>

      <STATICVARIABLES>

        <SVEXPORTFORMAT>
          $$SysName:XML
        </SVEXPORTFORMAT>

        <SVCURRENTCOMPANY>
          ${escapeXml(company)}
        </SVCURRENTCOMPANY>

      </STATICVARIABLES>

      <TDL>

        <TDLMESSAGE>

          <COLLECTION
            NAME="Group Collection"
          >

            <TYPE>
              Group
            </TYPE>

            <FETCH>

              Name,
              Parent,
              PrimaryGroup,
              IsRevenue,
              IsDeemedPositive

            </FETCH>

          </COLLECTION>

        </TDLMESSAGE>

      </TDL>

    </DESC>

  </BODY>

</ENVELOPE>

`;

}
export const getGroupBalanceXML = (

  company,
  groupName

) => {

  return `

<ENVELOPE>

    <HEADER>

        <VERSION>1</VERSION>

        <TALLYREQUEST>
            Export
        </TALLYREQUEST>

        <TYPE>
            Object
        </TYPE>

        <SUBTYPE>
            Group
        </SUBTYPE>

        <ID TYPE="Name">
            ${escapeXml(groupName)}
        </ID>

    </HEADER>

    <BODY>

        <DESC>

            <STATICVARIABLES>

                <SVEXPORTFORMAT>
                    $$SysName:XML
                </SVEXPORTFORMAT>

                <SVCURRENTCOMPANY>
                    ${escapeXml(company)}
                </SVCURRENTCOMPANY>

            </STATICVARIABLES>

            <FETCHLIST>

                <FETCH>Name</FETCH>

                <FETCH>Parent</FETCH>

                <FETCH>ClosingBalance</FETCH>

                <FETCH>OpeningBalance</FETCH>

            </FETCHLIST>

        </DESC>

    </BODY>

</ENVELOPE>

  `;

};



/* ==================================================
   ALL PARENT GROUP DETAILS XML
================================================== */

export const getAllParentGroupDetailsXML = (

  company,
  groupName

) => {

  return `

<ENVELOPE>

  <HEADER>

    <VERSION>1</VERSION>

    <TALLYREQUEST>
      Export
    </TALLYREQUEST>

    <TYPE>
      Collection
    </TYPE>

    <ID>
      AllParentGroupDetails
    </ID>

  </HEADER>

  <BODY>

    <DESC>

      <STATICVARIABLES>

        <SVCURRENTCOMPANY>
          ${escapeXml(company)}
        </SVCURRENTCOMPANY>

        <SVEXPORTFORMAT>
          $$SysName:XML
        </SVEXPORTFORMAT>

      </STATICVARIABLES>

      <TDL>

        <TDLMESSAGE>

          <COLLECTION
            NAME="AllParentGroupDetails"
          >

            <TYPE>
              Ledger
            </TYPE>

            <CHILDOF>
              ${escapeXml(groupName)}
            </CHILDOF>

            <FETCH>

              NAME,

              PARENT,

              ADDRESS,

              MAILINGNAME,

              STATENAME,

              STATE,

              LEDSTATENAME,

              COUNTRYNAME,

              LEDCOUNTRYNAME,

              PINCODE,

              PHONE,

              LEDGERPHONE,

              MOBILE,

              LEDGERMOBILE,

              FAX,

              EMAIL,

              LEDGEREMAIL,

              CONTACTPERSON,

              PARTYGSTIN,

              GSTREGISTRATIONTYPE,

              INCOMETAXNUMBER,

              OPENINGBALANCE,

              CLOSINGBALANCE

            </FETCH>

          </COLLECTION>

        </TDLMESSAGE>

      </TDL>

    </DESC>

  </BODY>

</ENVELOPE>

  `;

};
/* ===================================================
   PROFIT LOSS XML GENERATOR
=================================================== */
export const getProfitLossXML = (

  company,

  fromDate,

  toDate

) => `

<ENVELOPE>

  <HEADER>

    <VERSION>1</VERSION>

    <TALLYREQUEST>Export</TALLYREQUEST>

    <TYPE>Collection</TYPE>

    <ID>ProfitLossCollection</ID>

  </HEADER>

  <BODY>

    <DESC>

      <STATICVARIABLES>

        <SVCURRENTCOMPANY>
          ${escapeXml(company)}
        </SVCURRENTCOMPANY>

        <SVFROMDATE TYPE="Date">
          ${tallyDate(fromDate)}
        </SVFROMDATE>

        <SVTODATE TYPE="Date">
          ${tallyDate(toDate)}
        </SVTODATE>

        <SVEXPORTFORMAT>
          $$SysName:XML
        </SVEXPORTFORMAT>

      </STATICVARIABLES>

      <TDL>

        <TDLMESSAGE>

          <COLLECTION NAME="ProfitLossCollection">

            <TYPE>Group</TYPE>

            <FETCH>
              Name,
              Parent,
              OpeningBalance,
              ClosingBalance
            </FETCH>

            <FILTERS>
              IsProfitLossGroup
            </FILTERS>

          </COLLECTION>

          <SYSTEM TYPE="Formulae" NAME="IsProfitLossGroup">

            $$IsEqual:$Name:"Sales Accounts"
            OR
            $$IsEqual:$Name:"Purchase Accounts"
            OR
            $$IsEqual:$Name:"Direct Expenses"
            OR
            $$IsEqual:$Name:"Direct Incomes"
            OR
            $$IsEqual:$Name:"Indirect Expenses"
            OR
            $$IsEqual:$Name:"Indirect Incomes"
            OR
            $$IsEqual:$Name:"Stock-in-Hand"
            OR
            $$IsEqual:$Name:"Stock-in-hand"
            OR
            $$IsEqual:$Name:"Stock in Hand"

          </SYSTEM>

        </TDLMESSAGE>

      </TDL>

    </DESC>

  </BODY>

</ENVELOPE>

`;
// Shared GST-rate-by-duty-head formulas, used by both the StockItem and
// StockGroup GST exports below. Tally's GSTRATEDUTYHEAD field holds the
// short duty-head codes actually seen in real exports ("IGST", "CGST",
// "SGST/UTGST", "Cess") — NOT the long names ("Integrated Tax" etc.), which
// never match anything and silently produce blank rates. Confirmed live
// against a running Tally instance before writing this.
const GST_DUTY_HEAD_FORMULAE = `
<SYSTEM TYPE="Formulae" NAME="IsIGST">$GSTRatedutyhead = "IGST"</SYSTEM>
<SYSTEM TYPE="Formulae" NAME="IsCGST">$GSTRatedutyhead = "CGST"</SYSTEM>
<SYSTEM TYPE="Formulae" NAME="IsSGST">$GSTRatedutyhead = "SGST/UTGST"</SYSTEM>
<SYSTEM TYPE="Formulae" NAME="IsCess">$GSTRatedutyhead = "Cess"</SYSTEM>`;

// Rate/HSN methods shared by both collections below. HSN lives under the
// item/group's own HSNDetails list — a SEPARATE date-effective list from
// GSTDetails, not nested inside it (confirmed live: reading HSN from
// $GSTDetails[Last].HSNCode came back blank even for items with HSN set in
// Tally; $HSNDetails[Last].HSNCode is the correct path).
const gstRateMethods = (objectType) => `
<METHOD>HSNCode:$HSNDetails[Last].HSNCode</METHOD>
<METHOD>GSTRate:$GSTDetails[Last].StateWiseDetails[1].RateDetails[1].GSTRate</METHOD>
<METHOD>IGSTRate:$(${objectType},$Name).GSTDetails[Last].StateWiseDetails[1].RateDetails[1,@@IsIGST].GSTRate</METHOD>
<METHOD>CGSTRate:$(${objectType},$Name).GSTDetails[Last].StateWiseDetails[1].RateDetails[1,@@IsCGST].GSTRate</METHOD>
<METHOD>SGSTRate:$(${objectType},$Name).GSTDetails[Last].StateWiseDetails[1].RateDetails[1,@@IsSGST].GSTRate</METHOD>
<METHOD>CessRate:$(${objectType},$Name).GSTDetails[Last].StateWiseDetails[1].RateDetails[1,@@IsCess].GSTRate</METHOD>
<METHOD>GSTApplicable:$GSTDetails[Last].Applicability</METHOD>
<METHOD>GSTSrc:$GSTDetails[Last].SrcOfGSTDetails</METHOD>`;

// Company-level default GST rate. Items/groups whose GST source is "As per
// Company/Stock Group" store 0 in their own GSTDetails and take the rate set
// on the company, so the sync needs it to resolve the effective rate.
export const getCompanyDefaultGstRateXML = (company) => {
  return `
<ENVELOPE>
  <HEADER>
    <VERSION>1</VERSION>
    <TALLYREQUEST>Export</TALLYREQUEST>
    <TYPE>Collection</TYPE>
    <ID>CompanyDefaultGst</ID>
  </HEADER>
  <BODY>
    <DESC>
      <STATICVARIABLES>
        <SVCURRENTCOMPANY>${escapeXml(company)}</SVCURRENTCOMPANY>
        <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
      </STATICVARIABLES>
      <TDL>
        <TDLMESSAGE>
          ${GST_DUTY_HEAD_FORMULAE}
          <COLLECTION NAME="CompanyDefaultGst">
            <TYPE>Company</TYPE>
            <NATIVEMETHOD>Name</NATIVEMETHOD>
            <METHOD>IGSTRate:$GSTDetails[Last].StateWiseDetails[1].RateDetails[1,@@IsIGST].GSTRate</METHOD>
            <METHOD>CGSTRate:$GSTDetails[Last].StateWiseDetails[1].RateDetails[1,@@IsCGST].GSTRate</METHOD>
            <METHOD>SGSTRate:$GSTDetails[Last].StateWiseDetails[1].RateDetails[1,@@IsSGST].GSTRate</METHOD>
          </COLLECTION>
        </TDLMESSAGE>
      </TDL>
    </DESC>
  </BODY>
</ENVELOPE>`;
};

export const getStockGroupSummaryXML = (company) => {
  return `
<ENVELOPE>
  <HEADER>
    <VERSION>1</VERSION>
    <TALLYREQUEST>Export</TALLYREQUEST>
    <TYPE>Collection</TYPE>
    <ID>StockItemSummary</ID>
  </HEADER>
  <BODY>
    <DESC>
      <STATICVARIABLES>
        <SVCURRENTCOMPANY>${escapeXml(company)}</SVCURRENTCOMPANY>
        <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
      </STATICVARIABLES>
      <TDL>
        <TDLMESSAGE>
          ${GST_DUTY_HEAD_FORMULAE}
          <COLLECTION NAME="StockItemSummary" ISMODIFY="No" ISFIXED="No" ISINITIALIZE="Yes" ISOPTION="No" ISINTERNAL="No">
            <TYPE>StockItem</TYPE>
            <NATIVEMETHOD>Name</NATIVEMETHOD>
            <NATIVEMETHOD>Parent</NATIVEMETHOD>
            <NATIVEMETHOD>Alias</NATIVEMETHOD>
            <NATIVEMETHOD>PartNumber</NATIVEMETHOD>
            <NATIVEMETHOD>BaseUnits</NATIVEMETHOD>
            <NATIVEMETHOD>ClosingBalance</NATIVEMETHOD>
            <NATIVEMETHOD>ClosingValue</NATIVEMETHOD>
            <NATIVEMETHOD>BatchAllocations</NATIVEMETHOD>
            <METHOD>PartNoOut:$PartNoText</METHOD>
            <METHOD>MailingOut:$MailingName</METHOD>
            ${gstRateMethods("StockItem")}
          </COLLECTION>
        </TDLMESSAGE>
      </TDL>
    </DESC>
  </BODY>
</ENVELOPE>`;
};

// Batch-wise movement from vouchers: walks every voucher's inventory entries
// and returns each entry's batch allocations, plus the item's Part No and
// Mailing Name. Kept separate from getStockGroupSummaryXML because this is a
// Voucher collection, not a StockItem one, so it can't share that export.
// Dates are YYYYMMDD.
export const getVoucherBatchesXML = (company, fromDate = "20200401", toDate = "20270331") => `
<ENVELOPE>
<HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Collection</TYPE><ID>VoucherBatches</ID></HEADER>
<BODY><DESC>
<STATICVARIABLES>
<SVCURRENTCOMPANY>${escapeXml(company)}</SVCURRENTCOMPANY>
<SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
<SVFROMDATE TYPE="Date">${fromDate}</SVFROMDATE>
<SVTODATE TYPE="Date">${toDate}</SVTODATE>
</STATICVARIABLES>
<TDL><TDLMESSAGE>
<COLLECTION NAME="VoucherBatches" ISMODIFY="No">
<TYPE>Voucher</TYPE>
<WALK>AllInventoryEntries</WALK>
<NATIVEMETHOD>StockItemName, BatchAllocations</NATIVEMETHOD>
<FETCH>VoucherNumber, Date, AllInventoryEntries.StockItemName, AllInventoryEntries.BatchAllocations.*</FETCH>
<METHOD>PartNoOut : $PartNoText:StockItem:$StockItemName</METHOD>
<METHOD>MailingOut : $MailingName:StockItem:$StockItemName</METHOD>
</COLLECTION>
</TDLMESSAGE></TDL>
</DESC></BODY>
</ENVELOPE>`;

// Stock-GROUP-level GST — a business can set GST at the group level instead
// of per item; items with no GST override of their own fall back to this.
// Same validated formula pattern as getStockGroupSummaryXML above, just
// targeting Tally's StockGroup object type instead of StockItem.
export const getStockGroupGSTXML = (company) => {
  return `
<ENVELOPE>
  <HEADER>
    <VERSION>1</VERSION>
    <TALLYREQUEST>Export</TALLYREQUEST>
    <TYPE>Collection</TYPE>
    <ID>StockGroupGST</ID>
  </HEADER>
  <BODY>
    <DESC>
      <STATICVARIABLES>
        <SVCURRENTCOMPANY>${escapeXml(company)}</SVCURRENTCOMPANY>
        <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
      </STATICVARIABLES>
      <TDL>
        <TDLMESSAGE>
          ${GST_DUTY_HEAD_FORMULAE}
          <COLLECTION NAME="StockGroupGST" ISMODIFY="No" ISFIXED="No" ISINITIALIZE="Yes" ISOPTION="No" ISINTERNAL="No">
            <TYPE>StockGroup</TYPE>
            <NATIVEMETHOD>Name</NATIVEMETHOD>
            <NATIVEMETHOD>Parent</NATIVEMETHOD>
            ${gstRateMethods("StockGroup")}
          </COLLECTION>
        </TDLMESSAGE>
      </TDL>
    </DESC>
  </BODY>
</ENVELOPE>`;
};
/* ===================================================
   SIMPLE UNITS XML
=================================================== */

export const getUnitsXML = (company) => {

  return `

<ENVELOPE>

    <HEADER>

        <VERSION>1</VERSION>

        <TALLYREQUEST>
            Export
        </TALLYREQUEST>

        <TYPE>
            Collection
        </TYPE>

        <ID>
            TSPLSimpleUnits
        </ID>

    </HEADER>

    <BODY>

        <DESC>

            <STATICVARIABLES>

                <SVEXPORTFORMAT>
                    XML
                </SVEXPORTFORMAT>

                <SVCURRENTCOMPANY>
                    ${escapeXml(company)}
                </SVCURRENTCOMPANY>

            </STATICVARIABLES>

            <TDL>

                <TDLMESSAGE>

                    <COLLECTION
                        NAME="TSPLSimpleUnits"
                        ISMODIFY="No"
                        ISFIXED="No"
                        ISINITIALIZE="No"
                        ISOPTION="No"
                        ISINTERNAL="No"
                    >

                        <TYPE>
                            Unit
                        </TYPE>

                        <NATIVEMETHOD>
                            Name,
                            OriginalName,
                            IsSimpleUnit
                        </NATIVEMETHOD>

                        <FILTERS>
                            TSPLSimpleUnitsOnly
                        </FILTERS>

                    </COLLECTION>

                    <SYSTEM
                        TYPE="Formulae"
                        NAME="TSPLSimpleUnitsOnly"
                    >

                        $IsSimpleUnit

                    </SYSTEM>

                </TDLMESSAGE>

            </TDL>

        </DESC>

    </BODY>

</ENVELOPE>

  `;

};


export const getAllLedgersXML = (company) => {

  return `
<ENVELOPE>

  <HEADER>

    <VERSION>1</VERSION>

    <TALLYREQUEST>Export</TALLYREQUEST>

    <TYPE>Collection</TYPE>

    <ID>AllLedgers</ID>

  </HEADER>

  <BODY>

    <DESC>

      <STATICVARIABLES>

        <SVCURRENTCOMPANY>${escapeXml(company)}</SVCURRENTCOMPANY>

        <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>

      </STATICVARIABLES>

      <TDL>

        <TDLMESSAGE>

          <COLLECTION NAME="AllLedgers">

            <TYPE>Ledger</TYPE>

            <FETCH>

              NAME,
              ALIAS,
              PARENT,

              MAILINGNAME,
              ADDRESS,

              COUNTRYNAME,
              STATENAME,
              STATE,
              LEDSTATENAME,
              LEDCOUNTRYNAME,

              PINCODE,

              PHONE,
              PHONENUMBER,
              LEDGERPHONE,

              MOBILE,
              MOBILENUMBER,
              LEDGERMOBILE,

              FAX,

              EMAIL,
              LEDGEREMAIL,

              CONTACTPERSON,
              CONTACTDETAILS.*,

              PARTYGSTIN,
              GSTREGISTRATIONTYPE,
              PARTYREGISTRATIONTYPE,

              GSTIN,
              PLACEOFSUPPLY,

              LEDGSTREGDETAILS.*,

              INCOMETAXNUMBER,

              BANKNAME,
              BANKACCOUNTNUMBER,
              BANKBRANCHNAME,
              BANKIFSCODE,

              CREDITPERIOD,
              CREDITLIMIT,

              OPENINGBALANCE,
              CLOSINGBALANCE,

              GUID,
              MASTERID,
              ALTERID,

              ISBILLWISEON

            </FETCH>

          </COLLECTION>

        </TDLMESSAGE>

      </TDL>

    </DESC>

  </BODY>

</ENVELOPE>
`;
};



export const getPurchaseSalesLedgersXML = (company) => `
<ENVELOPE>
    <HEADER>
        <VERSION>1</VERSION>
        <TALLYREQUEST>Export</TALLYREQUEST>
        <TYPE>Collection</TYPE>
        <ID>PurchaseSalesLedgers</ID>
    </HEADER>

    <BODY>
        <DESC>

            <STATICVARIABLES>
                <SVCURRENTCOMPANY>${escapeXml(company)}</SVCURRENTCOMPANY>
                <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
            </STATICVARIABLES>

            <TDL>
                <TDLMESSAGE>

                    <COLLECTION
                        NAME="PurchaseSalesLedgers"
                        ISMODIFY="No"
                    >
                        <TYPE>Ledger</TYPE>

                        <FILTER>
                            IsPurchaseOrSales
                        </FILTER>

                        <FETCH>
                            NAME,
                            PARENT,
                            MASTERID,
                            ALTERID,
                            GUID
                        </FETCH>

                    </COLLECTION>

                    <SYSTEM
                        TYPE="Formulae"
                        NAME="IsPurchaseOrSales"
                    >
                        $Parent = "Purchase Accounts"
                        OR
                        $Parent = "Sales Accounts"
                    </SYSTEM>

                </TDLMESSAGE>
            </TDL>

        </DESC>
    </BODY>
</ENVELOPE>
`;

export const getGodownsXML = (company) => {

  // Collection export of every Godown master (incl. sub-godowns and ones with
  // no stock). The old "Godown Summary" report only listed godowns it chose to
  // display, so newly created / nested godowns never reached the cache.
  return `
<ENVELOPE>
  <HEADER>
    <VERSION>1</VERSION>
    <TALLYREQUEST>Export</TALLYREQUEST>
    <TYPE>Collection</TYPE>
    <ID>List of Godowns</ID>
  </HEADER>
  <BODY>
    <DESC>
      <STATICVARIABLES>
        <SVCURRENTCOMPANY>
          ${escapeXml(company)}
        </SVCURRENTCOMPANY>
        <SVEXPORTFORMAT>
          $$SysName:XML
        </SVEXPORTFORMAT>
      </STATICVARIABLES>
      <TDL>
        <TDLMESSAGE>
          <COLLECTION NAME="List of Godowns">
            <TYPE>Godown</TYPE>
            <FETCH>NAME</FETCH>
          </COLLECTION>
        </TDLMESSAGE>
      </TDL>
    </DESC>
  </BODY>
</ENVELOPE>
`;

};

// Tally's own "Godown Summary" report, exploded to every level: each godown
// row (DSPACCNAME) is followed by its stock groups, each group by its items,
// all with closing qty, rate and value (DSPSTKINFO) as the Tally screen shows.
// The output is flat, so the caller tells groups from items by name.
// (A "StockItem : Godown" collection came back empty from Tally.)
export const getGodownStockXML = (company, fromDate, toDate) => `
<ENVELOPE>
<HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Data</TYPE><ID>Godown Summary</ID></HEADER>
<BODY><DESC>
<STATICVARIABLES>
<SVCURRENTCOMPANY>${escapeXml(company)}</SVCURRENTCOMPANY>
<SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
${fromDate ? `<SVFROMDATE>${escapeXml(fromDate)}</SVFROMDATE>` : ""}
${toDate ? `<SVTODATE>${escapeXml(toDate)}</SVTODATE>` : ""}
<EXPLODEFLAG>Yes</EXPLODEFLAG>
<EXPLODEALLLEVELS>Yes</EXPLODEALLLEVELS>
</STATICVARIABLES>
</DESC></BODY>
</ENVELOPE>`;

// Live read of the voucher numbers of ONE voucher type in a date range
// (a financial year), so the next number is based on what Tally has right now
// (incl. vouchers entered directly in Tally after the last sync).
export const getVoucherNumbersByTypeXML = (company, typeName, fromDate, toDate) => `
<ENVELOPE>
  <HEADER>
    <VERSION>1</VERSION>
    <TALLYREQUEST>Export</TALLYREQUEST>
    <TYPE>Collection</TYPE>
    <ID>VchNumbersByType</ID>
  </HEADER>
  <BODY>
    <DESC>
      <STATICVARIABLES>
        <SVCURRENTCOMPANY>${escapeXml(company)}</SVCURRENTCOMPANY>
        <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
        <SVFROMDATE>${escapeXml(fromDate)}</SVFROMDATE>
        <SVTODATE>${escapeXml(toDate)}</SVTODATE>
      </STATICVARIABLES>
      <TDL>
        <TDLMESSAGE>
          <SYSTEM TYPE="Formulae" NAME="VchTypeMatch">
            $VoucherTypeName = "${tdlText(typeName)}"
          </SYSTEM>
          <COLLECTION NAME="VchNumbersByType">
            <TYPE>Voucher</TYPE>
            <FILTERS>VchTypeMatch</FILTERS>
            <FETCH>VOUCHERNUMBER</FETCH>
          </COLLECTION>
        </TDLMESSAGE>
      </TDL>
    </DESC>
  </BODY>
</ENVELOPE>
`;

// Every Voucher Type master of the company (built-in + custom), with its parent.
export const getVoucherTypesXML = (company) => `
<ENVELOPE>
  <HEADER>
    <VERSION>1</VERSION>
    <TALLYREQUEST>Export</TALLYREQUEST>
    <TYPE>Collection</TYPE>
    <ID>AllVoucherTypes</ID>
  </HEADER>
  <BODY>
    <DESC>
      <STATICVARIABLES>
        <SVCURRENTCOMPANY>${escapeXml(company)}</SVCURRENTCOMPANY>
        <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
      </STATICVARIABLES>
      <TDL>
        <TDLMESSAGE>
          <COLLECTION NAME="AllVoucherTypes" ISMODIFY="No">
            <TYPE>VoucherType</TYPE>
            <FETCH>NAME, PARENT, RESERVEDNAME, ISACTIVE, NUMBERINGMETHOD</FETCH>
          </COLLECTION>
        </TDLMESSAGE>
      </TDL>
    </DESC>
  </BODY>
</ENVELOPE>
`;

export const getSalesGroupXML = (company) => {
  return `
<ENVELOPE>
 <HEADER>
  <VERSION>1</VERSION>
  <TALLYREQUEST>Export</TALLYREQUEST>
  <TYPE>Collection</TYPE>
  <ID>SalesGroupOnly</ID>
 </HEADER>
 <BODY>
  <DESC>
   <STATICVARIABLES>
    <SVCURRENTCOMPANY>${escapeXml(company)}</SVCURRENTCOMPANY>
    <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
   </STATICVARIABLES>
   <TDL>
    <TDLMESSAGE>
     <SYSTEM TYPE="Formulae" NAME="SalesGroupFilter">
      $$IsEqual:$ReservedName:"Sales Accounts"
     </SYSTEM>
     <COLLECTION NAME="SalesGroupOnly">
      <TYPE>Group</TYPE>
      <FILTERS>SalesGroupFilter</FILTERS>
      <FETCH>Name</FETCH>
      <FETCH>ReservedName</FETCH>
      <FETCH>Parent</FETCH>
      <FETCH>OpeningBalance</FETCH>
      <FETCH>ClosingBalance</FETCH>
      <FETCH>GUID</FETCH>
      <FETCH>MasterID</FETCH>
      <FETCH>AlterID</FETCH>
     </COLLECTION>
    </TDLMESSAGE>
   </TDL>
  </DESC>
 </BODY>
</ENVELOPE>
  `;
};

export const getPurchaseGroupXML = (company) => {
  return `
<ENVELOPE>
 <HEADER>
  <VERSION>1</VERSION>
  <TALLYREQUEST>Export</TALLYREQUEST>
  <TYPE>Collection</TYPE>
  <ID>PurchaseGroupOnly</ID>
 </HEADER>
 <BODY>
  <DESC>
   <STATICVARIABLES>
    <SVCURRENTCOMPANY>${escapeXml(company)}</SVCURRENTCOMPANY>
    <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
   </STATICVARIABLES>
   <TDL>
    <TDLMESSAGE>
     <SYSTEM TYPE="Formulae" NAME="PurchaseGroupFilter">
      $$IsEqual:$ReservedName:"Purchase Accounts"
     </SYSTEM>
     <COLLECTION NAME="PurchaseGroupOnly">
      <TYPE>Group</TYPE>
      <FILTERS>PurchaseGroupFilter</FILTERS>
      <FETCH>Name</FETCH>
      <FETCH>ReservedName</FETCH>
      <FETCH>Parent</FETCH>
      <FETCH>OpeningBalance</FETCH>
      <FETCH>ClosingBalance</FETCH>
      <FETCH>GUID</FETCH>
      <FETCH>MasterID</FETCH>
      <FETCH>AlterID</FETCH>
     </COLLECTION>
    </TDLMESSAGE>
   </TDL>
  </DESC>
 </BODY>
</ENVELOPE>
  `;
};

export const getStockInHandXML = (company) => {
  return `
<ENVELOPE>
 <HEADER>
  <VERSION>1</VERSION>
  <TALLYREQUEST>Export</TALLYREQUEST>
  <TYPE>Collection</TYPE>
  <ID>StockInHandOnly</ID>
 </HEADER>
 <BODY>
  <DESC>
   <STATICVARIABLES>
    <SVCURRENTCOMPANY>${escapeXml(company)}</SVCURRENTCOMPANY>
    <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
   </STATICVARIABLES>
   <TDL>
    <TDLMESSAGE>
     <SYSTEM TYPE="Formulae" NAME="StockInHandFilter">
      $$IsEqual:$Name:"Stock-in-Hand" OR $$IsEqual:$Name:"Stock in Hand"
     </SYSTEM>
     <COLLECTION NAME="StockInHandOnly">
      <TYPE>Group</TYPE>
      <FILTERS>StockInHandFilter</FILTERS>
      <FETCH>Name</FETCH>
      <FETCH>Parent</FETCH>
      <FETCH>OpeningBalance</FETCH>
      <FETCH>ClosingBalance</FETCH>
     </COLLECTION>
    </TDLMESSAGE>
   </TDL>
  </DESC>
 </BODY>
</ENVELOPE>
  `;
};
export const getCompanyDetailsXML = (company) => {
  return `
<ENVELOPE>
    <HEADER>
        <VERSION>1</VERSION>
        <TALLYREQUEST>Export</TALLYREQUEST>
        <TYPE>Object</TYPE>
        <SUBTYPE>Company</SUBTYPE>
        <ID TYPE="Name">${escapeXml(company)}</ID>
    </HEADER>

    <BODY>
        <DESC>
            <STATICVARIABLES>
                <SVCURRENTCOMPANY>${escapeXml(company)}</SVCURRENTCOMPANY>
                <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
            </STATICVARIABLES>

            <FETCHLIST>
                <FETCH>NAME</FETCH>
                <FETCH>ADDRESS</FETCH>
                <FETCH>EMAIL</FETCH>
                <FETCH>STATENAME</FETCH>
                <FETCH>ISGSTON</FETCH>
                <FETCH>GSTREGISTRATIONTYPE</FETCH>
            </FETCHLIST>
        </DESC>
    </BODY>
</ENVELOPE>
`;
};
export const getCompanyGSTDetailsXML = (company) => {
  return `
<ENVELOPE>
    <HEADER>
        <VERSION>1</VERSION>
        <TALLYREQUEST>Export</TALLYREQUEST>
        <TYPE>Collection</TYPE>
        <ID>TaxUnitCollection</ID>
    </HEADER>

    <BODY>
        <DESC>

            <STATICVARIABLES>
                <SVCURRENTCOMPANY>${escapeXml(company)}</SVCURRENTCOMPANY>
                <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
            </STATICVARIABLES>

            <TDL>
                <TDLMESSAGE>

                    <COLLECTION NAME="TaxUnitCollection">
                        <TYPE>Tax Unit</TYPE>

                        <FETCH>NAME</FETCH>
                        <FETCH>GSTREGNUMBER</FETCH>
                        <FETCH>GSTREGISTRATIONDETAILS.LIST</FETCH>

                    </COLLECTION>

                </TDLMESSAGE>
            </TDL>

        </DESC>
    </BODY>
</ENVELOPE>
`;
};
export const getProfitLossReportXML = (company) => {
  return `
<ENVELOPE>
  <HEADER>
    <TALLYREQUEST>Export Data</TALLYREQUEST>
  </HEADER>

  <BODY>
    <EXPORTDATA>
      <REQUESTDESC>

        <REPORTNAME>Profit and Loss</REPORTNAME>

        <STATICVARIABLES>

          <SVEXPORTFORMAT>
            $$SysName:XML
          </SVEXPORTFORMAT>

          <SVCURRENTCOMPANY>
            ${escapeXml(company)}
          </SVCURRENTCOMPANY>

        </STATICVARIABLES>

      </REQUESTDESC>
    </EXPORTDATA>
  </BODY>
</ENVELOPE>
`;
};

// Checks whether a Sales voucher with the given reference number already
// exists in Tally — used before re-pushing a previously-failed/retried
// invoice, so a voucher that actually succeeded on an earlier attempt
// (but wasn't recorded as such on our side) isn't sent to Tally a second
// time, where it would be silently rejected as a duplicate
// (CREATED=0/ALTERED=0/EXCEPTIONS=1, no LINEERROR).
export const getSalesVoucherExistsXML = (company, referenceNo) => {
  return `
<ENVELOPE>
 <HEADER>
  <VERSION>1</VERSION>
  <TALLYREQUEST>Export</TALLYREQUEST>
  <TYPE>Collection</TYPE>
  <ID>SalesRefCheck</ID>
 </HEADER>
 <BODY>
  <DESC>
   <STATICVARIABLES>
    <SVCURRENTCOMPANY>${escapeXml(company)}</SVCURRENTCOMPANY>
    <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
   </STATICVARIABLES>
   <TDL>
    <TDLMESSAGE>
     <SYSTEM TYPE="Formulae" NAME="RefMatch">
      $VoucherTypeName = "Sales" AND $Reference = "${tdlText(referenceNo)}"
     </SYSTEM>
     <COLLECTION NAME="SalesRefCheck">
      <TYPE>Voucher</TYPE>
      <FILTERS>RefMatch</FILTERS>
      <FETCH>VOUCHERNUMBER</FETCH>
      <FETCH>REFERENCE</FETCH>
      <FETCH>DATE</FETCH>
      <FETCH>MASTERID</FETCH>
     </COLLECTION>
    </TDLMESSAGE>
   </TDL>
  </DESC>
 </BODY>
</ENVELOPE>
  `;
};

// Same check for any voucher type (Sales / Purchase): does a voucher of that
// type with this Reference exist? Used to resolve connector jobs whose result
// never arrived, so we learn whether Tally actually imported them.
export const getVoucherReferenceExistsXML = (company, referenceNo, voucherTypeName) => {
  return `
<ENVELOPE>
 <HEADER>
  <VERSION>1</VERSION>
  <TALLYREQUEST>Export</TALLYREQUEST>
  <TYPE>Collection</TYPE>
  <ID>VoucherRefCheck</ID>
 </HEADER>
 <BODY>
  <DESC>
   <STATICVARIABLES>
    <SVCURRENTCOMPANY>${escapeXml(company)}</SVCURRENTCOMPANY>
    <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
   </STATICVARIABLES>
   <TDL>
    <TDLMESSAGE>
     <SYSTEM TYPE="Formulae" NAME="RefMatch">
      $VoucherTypeName = "${tdlText(voucherTypeName)}" AND $Reference = "${tdlText(referenceNo)}"
     </SYSTEM>
     <COLLECTION NAME="VoucherRefCheck">
      <TYPE>Voucher</TYPE>
      <FILTERS>RefMatch</FILTERS>
      <FETCH>VOUCHERNUMBER</FETCH>
      <FETCH>REFERENCE</FETCH>
      <FETCH>DATE</FETCH>
      <FETCH>MASTERID</FETCH>
     </COLLECTION>
    </TDLMESSAGE>
   </TDL>
  </DESC>
 </BODY>
</ENVELOPE>
  `;
};

// Read-back of the auto-generated voucher number: Tally's import response
// only carries LASTVCHID (the voucher's master ID), not its number. This
// looks the voucher up by that master ID, which is unique, unlike Reference.
export const getVoucherNumberByMasterIdXML = (company, masterId) => {
  const id = tallyId(masterId);
  return `
<ENVELOPE>
 <HEADER>
  <VERSION>1</VERSION>
  <TALLYREQUEST>Export</TALLYREQUEST>
  <TYPE>Collection</TYPE>
  <ID>VchNumByMasterId</ID>
 </HEADER>
 <BODY>
  <DESC>
   <STATICVARIABLES>
    <SVCURRENTCOMPANY>${escapeXml(company)}</SVCURRENTCOMPANY>
    <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
   </STATICVARIABLES>
   <TDL>
    <TDLMESSAGE>
     <SYSTEM TYPE="Formulae" NAME="MasterIdMatch">
      $MasterID = ${id}
     </SYSTEM>
     <COLLECTION NAME="VchNumByMasterId">
      <TYPE>Voucher</TYPE>
      <FILTERS>MasterIdMatch</FILTERS>
      <FETCH>VOUCHERNUMBER</FETCH>
      <FETCH>VOUCHERTYPENAME</FETCH>
      <FETCH>REFERENCE</FETCH>
      <FETCH>DATE</FETCH>
      <FETCH>MASTERID</FETCH>
     </COLLECTION>
    </TDLMESSAGE>
   </TDL>
  </DESC>
 </BODY>
</ENVELOPE>
  `;
};

export function getSalesInvoiceDetailsXML(company, fromDate, toDate) {
  return `
<ENVELOPE>
  <HEADER>
    <VERSION>1</VERSION>
    <TALLYREQUEST>Export</TALLYREQUEST>
    <TYPE>Collection</TYPE>
    <ID>SalesInvoiceDetails</ID>
  </HEADER>
  <BODY>
    <DESC>
      <STATICVARIABLES>
        <SVCURRENTCOMPANY>${escapeXml(company)}</SVCURRENTCOMPANY>
        <SVFROMDATE TYPE="Date">${tallyDate(fromDate)}</SVFROMDATE>
        <SVTODATE TYPE="Date">${tallyDate(toDate)}</SVTODATE>
        <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
      </STATICVARIABLES>
      <TDL>
        <TDLMESSAGE>
          <COLLECTION NAME="SalesInvoiceDetails" ISMODIFY="No" ISFIXED="No" ISINITIALIZE="No" ISOPTION="No" ISINTERNAL="No">
            <TYPE>Voucher</TYPE>
            <FILTER>SalesInvoiceDeliveryOnly</FILTER>

            <NATIVEMETHOD>VoucherNumber</NATIVEMETHOD>
            <NATIVEMETHOD>Date</NATIVEMETHOD>
            <NATIVEMETHOD>VoucherTypeName</NATIVEMETHOD>
            <NATIVEMETHOD>PartyLedgerName</NATIVEMETHOD>

            <NATIVEMETHOD>Reference</NATIVEMETHOD>
            <NATIVEMETHOD>ReferenceDate</NATIVEMETHOD>
            <NATIVEMETHOD>OtherReference</NATIVEMETHOD>

            <!-- Confirmed live against a real Tally instance: Mode/Terms
                 of Payment on the printed invoice comes from
                 BasicDueDateOfPymt (e.g. "Cash"), NOT BasicPaymentTerms
                 or PaymentMode - neither of those is a real Tally voucher
                 method, so they always returned blank. -->
            <NATIVEMETHOD>BasicDueDateOfPymt</NATIVEMETHOD>

            <NATIVEMETHOD>BasicPurchaseOrderNo</NATIVEMETHOD>
            <NATIVEMETHOD>BasicOrderDate</NATIVEMETHOD>
            <NATIVEMETHOD>BasicOrderRef</NATIVEMETHOD>

            <NATIVEMETHOD>BasicShipDeliveryNote</NATIVEMETHOD>
            <NATIVEMETHOD>BasicShippingDate</NATIVEMETHOD>

            <NATIVEMETHOD>BasicShipDocumentNo</NATIVEMETHOD>
            <NATIVEMETHOD>BasicShippedBy</NATIVEMETHOD>
            <NATIVEMETHOD>BasicShipVesselNo</NATIVEMETHOD>
            <NATIVEMETHOD>BasicShipVesselDate</NATIVEMETHOD>

            <NATIVEMETHOD>BasicShipDestination</NATIVEMETHOD>
            <NATIVEMETHOD>BasicFinalDestination</NATIVEMETHOD>
            <NATIVEMETHOD>BasicShipDeliveryTerms</NATIVEMETHOD>
          </COLLECTION>

          <!-- $$IsSales matches every voucher type whose base type is Sales
               (e.g. "Sales GST", "Tax Invoice"), not only the one literally
               named "Sales" - a plain name check returned nothing for
               companies using custom sales voucher types. -->
          <SYSTEM TYPE="Formula" NAME="SalesInvoiceDeliveryOnly">
            $$IsSales:$VoucherTypeName
          </SYSTEM>
        </TDLMESSAGE>
      </TDL>
    </DESC>
    <DATA></DATA>
  </BODY>
</ENVELOPE>
`;
}

// ---------------------------------------------------------------------------
// Single-voucher fetches by master ID (LASTVCHID from the import response).
// Used by "send to Tally and print" to pull the just-created Sales voucher
// back so the existing voucher PDF can be rendered from the vouchers table.
// fromDate/toDate are optional YYYYMMDD strings that pin the period.
// ---------------------------------------------------------------------------
const periodVariables = (fromDate, toDate) =>
  fromDate && toDate
    ? `<SVFROMDATE TYPE="Date">${tallyDate(fromDate)}</SVFROMDATE>
        <SVTODATE TYPE="Date">${tallyDate(toDate)}</SVTODATE>`
    : "";

// Same collection and FETCH list as getLedgerVouchersXML, plus the master ID
// filter and MASTERID/GUID/ALTERID so the row can be upserted by GUID.
export function getLedgerVoucherByMasterIdXML(company, masterId, fromDate, toDate) {
  const id = tallyId(masterId);
  return `
<ENVELOPE>
  <HEADER>
    <VERSION>1</VERSION>
    <TALLYREQUEST>Export</TALLYREQUEST>
    <TYPE>Collection</TYPE>
    <ID>LedgerVoucherByMasterId</ID>
  </HEADER>
  <BODY>
    <DESC>
      <STATICVARIABLES>
        <SVCURRENTCOMPANY>${escapeXml(company)}</SVCURRENTCOMPANY>
        <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
        ${periodVariables(fromDate, toDate)}
      </STATICVARIABLES>
      <TDL>
        <TDLMESSAGE>
          <SYSTEM TYPE="Formulae" NAME="MasterIdMatch">$MasterID = ${id}</SYSTEM>
          <COLLECTION NAME="LedgerVoucherByMasterId" ISMODIFY="No">
            <TYPE>Voucher</TYPE>
            <FILTERS>MasterIdMatch</FILTERS>
            <FETCH>
              DATE, VOUCHERTYPENAME, VOUCHERNUMBER, PARTYLEDGERNAME, NARRATION,
              REFERENCE, REFERENCEDATE, PARTYGSTIN, PLACEOFSUPPLY,
              ISCANCELLED, ISOPTIONAL, GUID, MASTERID, ALTERID,
              ALLLEDGERENTRIES.LIST
            </FETCH>
          </COLLECTION>
        </TDLMESSAGE>
      </TDL>
    </DESC>
  </BODY>
</ENVELOPE>
`;
}

// Same dispatch/delivery fields as getSalesInvoiceDetailsXML for one voucher.
export function getSalesInvoiceDetailsByMasterIdXML(company, masterId, fromDate, toDate) {
  const id = tallyId(masterId);
  return `
<ENVELOPE>
  <HEADER>
    <VERSION>1</VERSION>
    <TALLYREQUEST>Export</TALLYREQUEST>
    <TYPE>Collection</TYPE>
    <ID>SalesInvoiceDetailsByMasterId</ID>
  </HEADER>
  <BODY>
    <DESC>
      <STATICVARIABLES>
        <SVCURRENTCOMPANY>${escapeXml(company)}</SVCURRENTCOMPANY>
        <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
        ${periodVariables(fromDate, toDate)}
      </STATICVARIABLES>
      <TDL>
        <TDLMESSAGE>
          <SYSTEM TYPE="Formulae" NAME="MasterIdMatch">$MasterID = ${id}</SYSTEM>
          <COLLECTION NAME="SalesInvoiceDetailsByMasterId" ISMODIFY="No">
            <TYPE>Voucher</TYPE>
            <FILTERS>MasterIdMatch</FILTERS>
            <NATIVEMETHOD>VoucherNumber</NATIVEMETHOD>
            <NATIVEMETHOD>Date</NATIVEMETHOD>
            <NATIVEMETHOD>VoucherTypeName</NATIVEMETHOD>
            <NATIVEMETHOD>Reference</NATIVEMETHOD>
            <NATIVEMETHOD>ReferenceDate</NATIVEMETHOD>
            <NATIVEMETHOD>OtherReference</NATIVEMETHOD>
            <NATIVEMETHOD>BasicDueDateOfPymt</NATIVEMETHOD>
            <NATIVEMETHOD>BasicPurchaseOrderNo</NATIVEMETHOD>
            <NATIVEMETHOD>BasicOrderDate</NATIVEMETHOD>
            <NATIVEMETHOD>BasicOrderRef</NATIVEMETHOD>
            <NATIVEMETHOD>BasicShipDeliveryNote</NATIVEMETHOD>
            <NATIVEMETHOD>BasicShippingDate</NATIVEMETHOD>
            <NATIVEMETHOD>BasicShipDocumentNo</NATIVEMETHOD>
            <NATIVEMETHOD>BasicShippedBy</NATIVEMETHOD>
            <NATIVEMETHOD>BasicShipVesselNo</NATIVEMETHOD>
            <NATIVEMETHOD>BasicShipVesselDate</NATIVEMETHOD>
            <NATIVEMETHOD>BasicShipDestination</NATIVEMETHOD>
            <NATIVEMETHOD>BasicFinalDestination</NATIVEMETHOD>
            <NATIVEMETHOD>BasicShipDeliveryTerms</NATIVEMETHOD>
          </COLLECTION>
        </TDLMESSAGE>
      </TDL>
    </DESC>
  </BODY>
</ENVELOPE>
`;
}
